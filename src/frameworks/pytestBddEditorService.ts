import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { GherkinDocument, Step } from '@cucumber/messages';
import { astRepository } from '../ast';
import { ConfigurationService } from '../configuration';
import { dialectService } from '../dialect';
import { WorkspaceEventBus } from '../eventBus';
import { parseGherkin } from '../parser';
import { RuleDiagnostic } from '../rules';
import { TextSpan } from '../tokenizer';
import { readTextFileAsync } from '../utils/asyncFs';
import { matchesAnyGlob } from '../utils/globMatcher';
import { ResourceIdentity } from '../utils/resourceIdentity';
import { canonicalizeResourceUri, isResourceUriCaseSensitive } from '../utils/uriCanonicalizer';
import { SourceLocationPresenter } from '../utils/sourceLocationPresenter';
import {
    getUriBaseName,
    isLineInsideDocString,
    isPythonResourceUri,
    resolveLineTokenRange
} from '../utils/sourceNavigation';
import {
    generateStepFunctionName,
    resolveUniquePythonFunctionName,
    sanitizePythonParameterName
} from '../utils/stepDefinitionGenerator';
import { resolveWorkspaceRootForUri } from '../utils/workspaceScope';
import { isWorkspaceTrusted, WorkspaceTrustRequiredError } from '../utils/workspaceTrust';
import {
    buildSafeInlineCodeSpan,
    createUntrustedMarkdownString,
    escapeMarkdownText
} from '../webview/security';
import {
    DetectionConfidence,
    FrameworkOperationResult,
    ProjectDetectionEvidence,
    okResult
} from './contracts';
import {
    ExtractedFeatureScenarioIdentities,
    extractFeatureIdentitiesFromGherkinDocument
} from './identities';
import {
    FrameworkOwnershipSource,
    FrameworkProjectDescriptor,
    resolveFeatureFrameworkOwnership
} from './ownership';
import {
    PytestBddBindingGraph,
    PytestBddConfigFileInput,
    PytestBddFeatureInput,
    PytestBddModuleInput,
    PytestBddResolvedScenarioBinding,
    buildPytestBddBindingGraph,
    getFeatureBindingState,
    getScenarioBindings,
    toFeatureFrameworkBindings
} from './pytestBddBindings';
import {
    detectPytestBddStatically,
    toProjectDetectionEvidence
} from './pytestBddDetection';
import { PytestBddDiscoveryService } from './pytestBddDiscovery';
import { PytestBddStepDecorator } from './pytestBddStepExtractor';
import { isPytestBddKeywordCompatible, matchPytestBddStep } from './pytestBddStepMatcher';
import {
    PytestBddModuleVisibilityScope,
    PytestBddScopedStepDefinition,
    PytestBddScopedStepResolution,
    PytestBddVisibilityIndex,
    buildPytestBddVisibilityIndex,
    resolveEffectiveGherkinStepKeywords,
    resolveModuleVisibilityScope,
    resolveStepInScope
} from './pytestBddVisibility';
import {
    PytestBddFixtureIntelligenceIndex,
    PytestBddParameterClassification,
    buildPytestBddFixtureIntelligenceIndex,
    findPytestBddFixtureReferences,
    inspectPositionInPythonModule
} from './pytestBddFixtures';
import {
    PytestBddPlannedTextEdit,
    PytestBddStepGenerationPlan,
    PytestBddStepGenerationRequest,
    planPytestBddStepGeneration,
    planPytestBddStepRename,
    preparePytestBddStepRename,
    resolvePytestBddGenerationDestination
} from './pytestBddRefactoring';
import { expandPytestBddStepForScenario } from './pytestBddWorkspaceAnalytics';

/**
 * Shared VS Code editor intelligence coordinator for `pytest-bdd` workspaces.
 *
 * Responsibilities:
 * - Routes `.feature` and `.py` editor features (Completion, Hover, Definition,
 *   References, Diagnostics, and Quick Fixes) strictly via framework ownership
 *   and detection confidence without affecting Behave workspaces.
 * - Lazily builds and caches per-project `PytestBddBindingGraph` and
 *   `PytestBddVisibilityIndex` snapshots using async filesystem reads plus live
 *   unsaved editor buffers, invalidated incrementally via `WorkspaceEventBus`.
 * - Never fabricates definitive `undefined-step` errors for unbound features,
 *   dynamic bindings, custom parsers, unknown/dynamic plugins, or ambiguous
 *   project ownership.
 */

const IGNORED_SCAN_DIRS = new Set([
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
    '.eggs',
    '.vscode-test',
    'test-results',
    'coverage'
]);

const NESTED_PROJECT_FILE_MARKERS = [
    'pyproject.toml',
    'pytest.ini',
    '.pytest.ini',
    'setup.cfg',
    'tox.ini',
    'behave.ini',
    '.behaverc',
    'behave.toml'
] as const;

async function pathExistsAsync(fsPath: string): Promise<boolean> {
    try {
        await fs.promises.access(fsPath);
        return true;
    } catch {
        return false;
    }
}

async function hasNestedProjectMarkerAsync(dirFsPath: string): Promise<boolean> {
    for (const marker of NESTED_PROJECT_FILE_MARKERS) {
        if (await pathExistsAsync(path.join(dirFsPath, marker))) {
            return true;
        }
    }
    // Standard Behave project layout (`<project>/features/steps`)
    if (await pathExistsAsync(path.join(dirFsPath, 'features', 'steps'))) {
        return true;
    }
    return false;
}

const PYTEST_CONFIG_FILENAMES = new Set([
    'pyproject.toml',
    'pytest.ini',
    '.pytest.ini',
    'setup.cfg',
    'tox.ini'
]);

const BEHAVE_CONFIG_FILENAMES = new Set([
    'behave.ini',
    '.behaverc',
    'behave.toml'
]);

const MAX_SCAN_DEPTH = 16;
const MAX_SCAN_FILES = 1500;
const MAX_OUTLINE_ROWS_PER_STEP = 100;
const MAX_FEATURE_AST_CACHE_ENTRIES = 2000;

export interface PytestBddEditorPerformanceMetrics {
    readonly fullBuildCount: number;
    readonly incrementalFeatureEdits: number;
    readonly astCacheHits: number;
    readonly astCacheMisses: number;
    readonly scopeCacheHits: number;
    readonly invalidationCount: number;
}

interface CachedFeatureAstEntry {
    readonly text: string;
    readonly document?: GherkinDocument;
    readonly scenarios: readonly ExtractedFeatureScenarioIdentities[];
}

/**
 * Extracts a compact structural signature of Gherkin block headers (`Feature:`,
 * `Rule:`, `Scenario:`, `Scenario Outline:`, `Examples:`) so typing inside
 * step lines can skip full project invalidation while any header edit still
 * triggers binding graph refresh.
 */
function extractFeatureStructuralSignature(text: string): string {
    const dialect = dialectService.detectDialect(text);
    const blockKeywords = new Set<string>();
    for (const group of [
        dialect.feature,
        dialect.rule,
        dialect.background,
        dialect.scenario,
        dialect.scenarioOutline,
        dialect.examples
    ]) {
        if (!Array.isArray(group)) {
            continue;
        }
        for (const kw of group) {
            const norm = String(kw || '').trim().toLowerCase();
            if (norm) {
                blockKeywords.add(norm);
            }
        }
    }

    const headers: string[] = [`lang:${dialect.name || ''}`];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }
        if (trimmed.startsWith('@') || trimmed.startsWith('|')) {
            headers.push(`${i}:${trimmed}`);
            continue;
        }
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx > 0) {
            const prefix = trimmed.slice(0, colonIdx).trim().toLowerCase();
            if (blockKeywords.has(prefix)) {
                headers.push(`${i}:${trimmed}`);
            }
        }
    }
    return headers.join('\n');
}

export interface PytestBddProjectIntelligenceSnapshot {
    readonly projectRootUri: vscode.Uri;
    readonly projectRootCanonicalUri: string;
    readonly generation: number;
    readonly explicitFramework: 'auto' | 'behave' | 'pytest-bdd';
    readonly bindingGraph: PytestBddBindingGraph;
    readonly visibilityIndex: PytestBddVisibilityIndex;
    readonly fixtureIndex: PytestBddFixtureIntelligenceIndex;
    readonly projectDescriptor: FrameworkProjectDescriptor;
    readonly featureAstByCanonicalUri: ReadonlyMap<string, GherkinDocument>;
    readonly featureSourcesByCanonicalUri: ReadonlyMap<string, string>;
    readonly moduleSourcesByCanonicalUri: ReadonlyMap<string, string>;
    readonly featureUriByCanonicalUri: ReadonlyMap<string, vscode.Uri>;
    readonly moduleUriByCanonicalUri: ReadonlyMap<string, vscode.Uri>;
    readonly hasPytestBddEvidence: boolean;
    readonly hasBehaveEvidence: boolean;
}

export type PytestBddRoutingResult =
    | {
          readonly decision: 'behave';
          readonly confidence?: DetectionConfidence;
          readonly source?: FrameworkOwnershipSource;
      }
    | {
          readonly decision: 'pytest-bdd';
          readonly confidence: DetectionConfidence;
          readonly source: FrameworkOwnershipSource;
          readonly snapshot: PytestBddProjectIntelligenceSnapshot;
      }
    | {
          readonly decision: 'ambiguous';
          readonly candidateFrameworkIds: readonly string[];
          readonly reasons: readonly string[];
          readonly remediation: string;
          readonly snapshot: PytestBddProjectIntelligenceSnapshot;
      };

export interface PytestBddOutlineRowInfo {
    readonly columns: readonly string[];
    readonly values: readonly string[];
    readonly line?: number;
}

export interface PytestBddBackgroundConsumerContext {
    readonly scopes: readonly PytestBddModuleVisibilityScope[];
    readonly bindings: readonly PytestBddResolvedScenarioBinding[];
    readonly isOutline: boolean;
    readonly outlineRows: readonly PytestBddOutlineRowInfo[];
}

export interface PytestBddFeatureLineContext {
    readonly bindingState: 'bound' | 'unbound' | 'dynamic_possible';
    readonly featureRelativePath: string;
    readonly scenarioName?: string;
    readonly scenarioOrdinal?: number;
    readonly ruleName?: string;
    readonly ruleOrdinal?: number;
    readonly isOnScenarioHeader: boolean;
    readonly isInBackground: boolean;
    readonly outlineRows?: readonly PytestBddOutlineRowInfo[];
    readonly backgroundConsumers?: readonly PytestBddBackgroundConsumerContext[];
    readonly bindings: readonly PytestBddResolvedScenarioBinding[];
    readonly scopes: readonly PytestBddModuleVisibilityScope[];
}

export interface PytestBddQuickFixStubResult {
    readonly insertText: string;
    readonly importStatement?: string;
    readonly functionName: string;
}

function spanToVsCodeRange(span: TextSpan): vscode.Range {
    return new vscode.Range(span.startLine, span.startCol, span.endLine, span.endCol);
}

function normalizePosixRel(rootFsPath: string, targetFsPath: string): string | undefined {
    const rel = path.relative(rootFsPath, targetFsPath).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
        return undefined;
    }
    return rel;
}

async function scanProjectFilesAsync(
    rootFsPath: string,
    rootUri: vscode.Uri,
    ignoreGlobs: readonly string[] = [],
    token?: vscode.CancellationToken
): Promise<string[]> {
    const out: string[] = [];
    const caseSensitive = isResourceUriCaseSensitive(rootUri.toString());
    const hasIgnoreGlobs = ignoreGlobs.length > 0;

    const walk = async (dirFsPath: string, depth: number): Promise<void> => {
        if (depth > MAX_SCAN_DEPTH || out.length >= MAX_SCAN_FILES || token?.isCancellationRequested) {
            return;
        }
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dirFsPath, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (out.length >= MAX_SCAN_FILES || token?.isCancellationRequested) {
                return;
            }
            if (entry.isSymbolicLink()) {
                continue;
            }
            const fullPath = path.join(dirFsPath, entry.name);
            const entryUri = hasIgnoreGlobs ? vscode.Uri.file(fullPath) : undefined;
            if (entry.isDirectory()) {
                const dirKey = caseSensitive ? entry.name : entry.name.toLowerCase();
                if (IGNORED_SCAN_DIRS.has(dirKey)) {
                    continue;
                }
                if (
                    entryUri &&
                    matchesAnyGlob(entryUri, ignoreGlobs, {
                        rootUri,
                        caseSensitive
                    })
                ) {
                    continue;
                }
                await walk(fullPath, depth + 1);
            } else if (entry.isFile()) {
                if (
                    entryUri &&
                    matchesAnyGlob(entryUri, ignoreGlobs, {
                        rootUri,
                        caseSensitive
                    })
                ) {
                    continue;
                }
                const rel = normalizePosixRel(rootFsPath, fullPath);
                if (rel) {
                    out.push(rel);
                }
            }
        }
    };

    await walk(rootFsPath, 0);
    return out;
}

function buildOpenDocumentLookup(): Map<string, string> {
    const openDocs = new Map<string, string>();
    for (const doc of vscode.workspace.textDocuments) {
        if (!doc.isClosed) {
            openDocs.set(ResourceIdentity.getCanonicalUriString(doc.uri), doc.getText());
        }
    }
    return openDocs;
}

function hasStaticBehaveImport(source: string): boolean {
    const lines = source.split(/\r?\n/);
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }
        if (
            trimmed.startsWith('from behave ') ||
            trimmed.startsWith('from behave.') ||
            trimmed === 'import behave' ||
            trimmed.startsWith('import behave ') ||
            trimmed.startsWith('import behave,')
        ) {
            return true;
        }
    }
    return false;
}

function buildParseSnippetAndLabelLocal(pattern: string): {
    snippet: vscode.SnippetString;
    label: string;
} {
    const snippet = new vscode.SnippetString();
    let label = '';
    let literalBuf = '';
    let counter = 1;

    const flushLiteral = () => {
        if (literalBuf.length > 0) {
            snippet.appendText(literalBuf);
            label += literalBuf;
            literalBuf = '';
        }
    };

    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '{') {
            if (pattern[i + 1] === '{') {
                literalBuf += '{';
                i++;
                continue;
            }
            const closeIdx = pattern.indexOf('}', i + 1);
            if (closeIdx !== -1) {
                const inside = pattern.slice(i + 1, closeIdx);
                const colonIdx = inside.indexOf(':');
                const rawName = (colonIdx === -1 ? inside : inside.slice(0, colonIdx)).trim();
                const cleanName = rawName.replace(/[?*+]$/, '').trim() || `param${counter}`;
                flushLiteral();
                const displayToken = `<${cleanName}>`;
                snippet.appendPlaceholder(displayToken, counter++);
                label += displayToken;
                i = closeIdx;
                continue;
            }
        } else if (ch === '}' && pattern[i + 1] === '}') {
            literalBuf += '}';
            i++;
            continue;
        }
        literalBuf += ch;
    }
    flushLiteral();
    return { snippet, label };
}

function buildRegexSnippetAndLabelLocal(pattern: string): {
    snippet: vscode.SnippetString;
    label: string;
} {
    let cleaned = pattern;
    if (cleaned.startsWith('^')) {
        cleaned = cleaned.slice(1);
    }
    if (cleaned.endsWith('$')) {
        cleaned = cleaned.slice(0, -1);
    }
    const snippet = new vscode.SnippetString();
    let label = '';
    let literalBuf = '';
    let counter = 1;

    const flushLiteral = () => {
        if (literalBuf.length > 0) {
            snippet.appendText(literalBuf);
            label += literalBuf;
            literalBuf = '';
        }
    };

    for (let i = 0; i < cleaned.length; i++) {
        if (cleaned[i] === '(' && cleaned.startsWith('(?P<', i)) {
            const closeAngle = cleaned.indexOf('>', i + 4);
            if (closeAngle !== -1) {
                // Find matching ')'
                let depth = 1;
                let j = closeAngle + 1;
                while (j < cleaned.length && depth > 0) {
                    if (cleaned[j] === '\\') {
                        j += 2;
                        continue;
                    }
                    if (cleaned[j] === '(') {
                        depth++;
                    } else if (cleaned[j] === ')') {
                        depth--;
                    }
                    j++;
                }
                if (depth === 0) {
                    const name = cleaned.slice(i + 4, closeAngle).trim() || `param${counter}`;
                    flushLiteral();
                    const token = `<${name}>`;
                    snippet.appendPlaceholder(token, counter++);
                    label += token;
                    i = j - 1;
                    continue;
                }
            }
        }
        if (cleaned[i] === '\\' && i + 1 < cleaned.length) {
            const next = cleaned[i + 1];
            if ('.^$*+?()[]{}|\\/'.includes(next)) {
                literalBuf += next;
                i++;
                continue;
            }
        }
        literalBuf += cleaned[i];
    }
    flushLiteral();
    return { snippet, label };
}

function serializePython3String(text: string): string {
    const escaped = text
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u2028\u2029]/g, ch => {
            const code = ch.charCodeAt(0);
            return code <= 0xff
                ? `\\x${code.toString(16).padStart(2, '0')}`
                : `\\u${code.toString(16).padStart(4, '0')}`;
        });
    return `"${escaped}"`;
}

function formatPytestBddDecoratorPreview(dec: PytestBddStepDecorator): string {
    const fnName = dec.functionName || 'step_impl';
    const params = dec.functionParams.join(', ');
    const asyncPrefix = dec.isAsync ? 'async ' : '';
    const extraParts: string[] = [];
    if (dec.targetFixture) {
        extraParts.push(`target_fixture=${serializePython3String(dec.targetFixture)}`);
    }
    if (dec.converterNames.length > 0) {
        extraParts.push(`converters={${dec.converterNames.map(c => `"${c}": ...`).join(', ')}}`);
    }
    const extraSuffix = extraParts.length > 0 ? `, ${extraParts.join(', ')}` : '';
    let argPreview: string;
    if (dec.evaluationStatus === 'custom_parser' || dec.evaluationStatus === 'dynamic') {
        argPreview = dec.pattern;
    } else if (dec.parserKind === 'literal') {
        argPreview = serializePython3String(dec.pattern);
    } else {
        argPreview = `parsers.${dec.parserKind}(${serializePython3String(dec.pattern)})`;
    }
    return `@${dec.type}(${argPreview}${extraSuffix})\n${asyncPrefix}def ${fnName}(${params}):`;
}

/**
 * Builds a clean, standalone `pytest-bdd` Python step definition stub ready to
 * insert into a bound test module.
 */
export function buildPytestBddQuickFixStub(
    stepText: string,
    semanticType: 'given' | 'when' | 'then' | 'step',
    targetModuleContent: string
): PytestBddQuickFixStubResult {
    const pyKeyword = semanticType === 'given' || semanticType === 'when' || semanticType === 'then'
        ? semanticType
        : 'given';
    const baseFnName = generateStepFunctionName(stepText);
    const functionName = resolveUniquePythonFunctionName(baseFnName, targetModuleContent);

    // Convert `<placeholder>` tokens (if present from an outline step) into `parsers.parse("{placeholder}")`
    const placeholders: string[] = [];
    const usedParams = new Set<string>();
    const paramByRawName = new Map<string, string>();
    let hasPlaceholders = false;
    const rawTokens: Array<{ kind: 'literal'; text: string } | { kind: 'param'; name: string }> = [];
    let litBuf = '';
    const flushLit = () => {
        if (litBuf) {
            rawTokens.push({ kind: 'literal', text: litBuf });
            litBuf = '';
        }
    };
    for (let i = 0; i < stepText.length; i++) {
        if (stepText[i] === '<') {
            const closeIdx = stepText.indexOf('>', i + 1);
            if (closeIdx > i + 1) {
                const rawName = stepText.slice(i + 1, closeIdx).trim();
                const looksLikeMarkup =
                    rawName.startsWith('/') ||
                    rawName.endsWith('/') ||
                    rawName.includes('://') ||
                    rawName.includes('=') ||
                    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawName);
                if (rawName && !looksLikeMarkup && !rawName.includes('<')) {
                    hasPlaceholders = true;
                    let safeParam = paramByRawName.get(rawName);
                    if (!safeParam) {
                        safeParam = sanitizePythonParameterName(rawName, usedParams);
                        paramByRawName.set(rawName, safeParam);
                        placeholders.push(safeParam);
                    }
                    flushLit();
                    rawTokens.push({ kind: 'param', name: safeParam });
                    i = closeIdx;
                    continue;
                }
            }
        }
        litBuf += stepText[i];
    }
    flushLit();

    let parsePattern = '';
    for (const tok of rawTokens) {
        if (tok.kind === 'param') {
            parsePattern += `{${tok.name}}`;
        } else {
            // Escape literal `{` / `}` braces inside `parsers.parse(...)` so they don't break parse syntax
            parsePattern += hasPlaceholders
                ? tok.text.replace(/\{/g, '{{').replace(/\}/g, '}}')
                : tok.text;
        }
    }

    const decoratorArg = hasPlaceholders
        ? `parsers.parse(${serializePython3String(parsePattern)})`
        : serializePython3String(stepText);
    const paramList = placeholders.join(', ');
    const insertText = `\n\n@${pyKeyword}(${decoratorArg})\ndef ${functionName}(${paramList}):\n    raise NotImplementedError(${serializePython3String(`Step not implemented: ${stepText}`)})\n`;

    const neededImports: string[] = [];
    const importedSymbols = new Set<string>();
    const importRe = /^\s*from\s+pytest_bdd\s+import\s+(?:\(([\s\S]*?)\)|([^\r\n#]+))/gm;
    let impMatch: RegExpExecArray | null;
    while ((impMatch = importRe.exec(targetModuleContent)) !== null) {
        const body = (impMatch[1] ?? impMatch[2] ?? '').replace(/#[^\r\n]*/g, '');
        for (const part of body.split(',')) {
            const clean = part.trim().split(/\s+as\s+/)[0]?.trim();
            if (clean) {
                importedSymbols.add(clean);
            }
        }
    }
    const hasPytestBddImport = (sym: string): boolean => importedSymbols.has(sym);
    if (!hasPytestBddImport(pyKeyword)) {
        neededImports.push(pyKeyword);
    }
    if (hasPlaceholders && !hasPytestBddImport('parsers')) {
        neededImports.push('parsers');
    }

    const importStatement =
        neededImports.length > 0 ? `from pytest_bdd import ${neededImports.join(', ')}\n` : undefined;

    return Object.freeze({
        insertText,
        ...(importStatement ? { importStatement } : {}),
        functionName
    });
}

function extractScenarioOutlineRows(
    scenarioNode: any,
    maxRows: number = MAX_OUTLINE_ROWS_PER_STEP
): {
    readonly rows: readonly PytestBddOutlineRowInfo[];
    readonly totalRowCount: number;
} {
    const rows: PytestBddOutlineRowInfo[] = [];
    let totalRowCount = 0;
    if (scenarioNode?.examples && Array.isArray(scenarioNode.examples)) {
        for (const block of scenarioNode.examples) {
            const columns = (block.tableHeader?.cells ?? []).map((c: any) => String(c.value ?? ''));
            const body = Array.isArray(block.tableBody) ? block.tableBody : [];
            totalRowCount += body.length;
            for (const row of body) {
                if (rows.length >= maxRows) {
                    continue;
                }
                rows.push({
                    columns,
                    values: (row.cells ?? []).map((c: any) => String(c.value ?? '')),
                    line: row.location?.line
                });
            }
        }
    }
    return { rows, totalRowCount };
}

function buildStepEvaluationCandidates(
    stepText: string,
    isBackground: boolean,
    outlineRows: readonly PytestBddOutlineRowInfo[],
    isOutline: boolean = outlineRows.length > 0
): readonly { readonly text: string; readonly rowLine?: number; readonly hasMissingPlaceholder: boolean }[] {
    const expanded = expandPytestBddStepForScenario({
        stepText,
        isBackground,
        isOutline,
        rows: outlineRows,
        maxRows: MAX_OUTLINE_ROWS_PER_STEP
    });
    return expanded.candidates.map(c => ({
        text: c.text,
        ...(c.rowLines.length > 0 ? { rowLine: c.rowLines[0] } : {}),
        hasMissingPlaceholder: c.hasMissingPlaceholder
    }));
}

export class PytestBddEditorIntelligenceService implements vscode.Disposable {
    private readonly snapshotsByRoot = new Map<string, PytestBddProjectIntelligenceSnapshot>();
    private readonly inFlightByRoot = new Map<string, Promise<PytestBddProjectIntelligenceSnapshot | undefined>>();
    private readonly generationByRoot = new Map<string, number>();
    private readonly featureAstCache = new Map<string, CachedFeatureAstEntry>();
    private readonly scopeCacheByIndex = new WeakMap<PytestBddVisibilityIndex, Map<string, PytestBddModuleVisibilityScope>>();
    private fullBuildCount = 0;
    private incrementalFeatureEdits = 0;
    private astCacheHits = 0;
    private astCacheMisses = 0;
    private scopeCacheHits = 0;
    private invalidationCount = 0;
    private eventBusDisposable?: vscode.Disposable;
    private disposed = false;

    constructor(
        private readonly configService?: ConfigurationService,
        private readonly discoveryService?: PytestBddDiscoveryService,
        eventBus?: WorkspaceEventBus
    ) {
        if (eventBus) {
            this.setEventBus(eventBus);
        }
    }

    public getPerformanceMetrics(): PytestBddEditorPerformanceMetrics {
        return Object.freeze({
            fullBuildCount: this.fullBuildCount,
            incrementalFeatureEdits: this.incrementalFeatureEdits,
            astCacheHits: this.astCacheHits,
            astCacheMisses: this.astCacheMisses,
            scopeCacheHits: this.scopeCacheHits,
            invalidationCount: this.invalidationCount
        });
    }

    private clearFeatureAstCacheUnderRoot(uri: vscode.Uri): void {
        const canonical = ResourceIdentity.getCanonicalUriString(uri);
        this.featureAstCache.delete(canonical);
        for (const key of Array.from(this.featureAstCache.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonical)) {
                this.featureAstCache.delete(key);
            }
        }
    }

    private invalidateRootsMatchingUri(uri: vscode.Uri): void {
        const canonical = ResourceIdentity.getCanonicalUriString(uri);
        let invalidatedAny = false;
        for (const [rootCanonical, snap] of Array.from(this.snapshotsByRoot.entries())) {
            if (
                ResourceIdentity.isUriUnderRoot(uri, snap.projectRootUri) ||
                ResourceIdentity.isUriUnderRoot(snap.projectRootUri, uri)
            ) {
                this.invalidateProject(rootCanonical);
                invalidatedAny = true;
            }
        }
        for (const inFlightRoot of Array.from(this.inFlightByRoot.keys())) {
            if (
                ResourceIdentity.isUriUnderRoot(canonical, inFlightRoot) ||
                ResourceIdentity.isUriUnderRoot(inFlightRoot, canonical)
            ) {
                this.invalidateProject(inFlightRoot);
                invalidatedAny = true;
            }
        }
        if (!invalidatedAny) {
            const root = this.resolveProjectRootUri(uri);
            if (root) {
                const rootCanonical = ResourceIdentity.getCanonicalUriString(root);
                if (this.snapshotsByRoot.has(rootCanonical) || this.inFlightByRoot.has(rootCanonical)) {
                    this.invalidateProject(rootCanonical);
                }
            }
        }
    }

    /**
     * Evicts all cached snapshots, in-flight builds, generation counters, and
     * feature AST entries belonging to a removed workspace folder (including
     * any nested project roots discovered underneath it).
     */
    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        const canonicalFolder = ResourceIdentity.getCanonicalUriString(folderUri);
        this.clearFeatureAstCacheUnderRoot(folderUri);
        this.invalidateRootsMatchingUri(folderUri);
        for (const rootKey of Array.from(this.generationByRoot.keys())) {
            if (ResourceIdentity.isUriUnderRoot(rootKey, canonicalFolder)) {
                this.generationByRoot.delete(rootKey);
            }
        }
    }

    private getCachedModuleScope(
        visibilityIndex: PytestBddVisibilityIndex,
        moduleCanonicalUri: string
    ): PytestBddModuleVisibilityScope {
        let map = this.scopeCacheByIndex.get(visibilityIndex);
        if (!map) {
            map = new Map<string, PytestBddModuleVisibilityScope>();
            this.scopeCacheByIndex.set(visibilityIndex, map);
        }
        const cached = map.get(moduleCanonicalUri);
        if (cached) {
            this.scopeCacheHits++;
            return cached;
        }
        const computed = resolveModuleVisibilityScope(visibilityIndex, moduleCanonicalUri);
        map.set(moduleCanonicalUri, computed);
        return computed;
    }

    public setEventBus(eventBus: WorkspaceEventBus): void {
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = eventBus.onEvent(e => {
            if (this.disposed) {
                return;
            }
            if (e.type === 'pytestBddScopeInvalidated') {
                this.invalidateProject(e.projectRootCanonicalUri);
                try {
                    this.invalidateRootsMatchingUri(vscode.Uri.parse(e.projectRootCanonicalUri));
                } catch {
                    // Exact canonical key already invalidated above
                }
            } else if (e.type === 'diagnosticsConfigChanged') {
                this.invalidateAll();
            } else if (e.type === 'filesCreated') {
                for (const fileUri of e.files) {
                    this.invalidateRootsMatchingUri(fileUri);
                }
            } else if (e.type === 'filesDeleted') {
                for (const fileUri of e.files) {
                    this.clearFeatureAstCacheUnderRoot(fileUri);
                    this.invalidateRootsMatchingUri(fileUri);
                }
            } else if (e.type === 'filesRenamed') {
                for (const pair of e.files) {
                    this.clearFeatureAstCacheUnderRoot(pair.oldUri);
                    this.invalidateRootsMatchingUri(pair.oldUri);
                    this.invalidateRootsMatchingUri(pair.newUri);
                }
            } else if (e.type === 'stepDefinitionsUpdated' || e.type === 'stepFileDeleted') {
                this.invalidateRootsMatchingUri(e.uri);
            } else if (e.type === 'textDocumentChanged') {
                const doc = e.event.document;
                const uri = doc.uri;
                const isFeature = (uri.path || uri.fsPath || '').toLowerCase().endsWith('.feature');
                const isPy = isPythonResourceUri(uri);
                if (!isPy && !isFeature) {
                    return;
                }
                if (isFeature) {
                    const canonical = ResourceIdentity.getCanonicalUriString(uri);
                    const newText = doc.getText();
                    const newSig = extractFeatureStructuralSignature(newText);
                    let handledIncrementally = false;
                    let matchedAnySnapshot = false;

                    for (const [rootCanonical, snap] of Array.from(this.snapshotsByRoot.entries())) {
                        if (!ResourceIdentity.isUriUnderRoot(uri, snap.projectRootUri)) {
                            continue;
                        }
                        matchedAnySnapshot = true;
                        // Pure Behave snapshot in auto mode: editing a .feature cannot add pytest-bdd evidence
                        if (!snap.hasPytestBddEvidence && snap.explicitFramework === 'auto') {
                            this.incrementalFeatureEdits++;
                            handledIncrementally = true;
                            continue;
                        }
                        const prevText = snap.featureSourcesByCanonicalUri.get(canonical);
                        if (prevText !== undefined && extractFeatureStructuralSignature(prevText) === newSig) {
                            // Step-only edit: preserve cached bindingGraph, visibilityIndex, and fixtureIndex!
                            this.incrementalFeatureEdits++;
                            handledIncrementally = true;
                            continue;
                        }
                        this.invalidateProject(rootCanonical);
                    }
                    if (!matchedAnySnapshot && !handledIncrementally) {
                        const root = this.resolveProjectRootUri(uri);
                        if (root) {
                            const rootCanonical = ResourceIdentity.getCanonicalUriString(root);
                            if (this.inFlightByRoot.has(rootCanonical)) {
                                this.invalidateProject(rootCanonical);
                            }
                        }
                    }
                    return;
                }
                // Python file edit: invalidate only enclosing project snapshot(s)
                this.invalidateRootsMatchingUri(uri);
            }
        });
    }

    public invalidateProject(rootCanonicalUri: string): void {
        this.invalidationCount++;
        const nextGen = (this.generationByRoot.get(rootCanonicalUri) ?? 0) + 1;
        this.generationByRoot.set(rootCanonicalUri, nextGen);
        this.snapshotsByRoot.delete(rootCanonicalUri);
        this.inFlightByRoot.delete(rootCanonicalUri);
    }

    public invalidateAll(): void {
        this.invalidationCount++;
        const allRoots = new Set<string>([
            ...this.snapshotsByRoot.keys(),
            ...this.inFlightByRoot.keys(),
            ...this.generationByRoot.keys()
        ]);
        for (const root of allRoots) {
            this.generationByRoot.set(root, (this.generationByRoot.get(root) ?? 0) + 1);
        }
        this.snapshotsByRoot.clear();
        this.inFlightByRoot.clear();
    }

    public dispose(): void {
        this.disposed = true;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        this.snapshotsByRoot.clear();
        this.inFlightByRoot.clear();
        this.generationByRoot.clear();
        this.featureAstCache.clear();
    }

    private resolveProjectRootUri(uri: vscode.Uri, overrideRootUri?: vscode.Uri): vscode.Uri | undefined {
        if (overrideRootUri) {
            return overrideRootUri;
        }
        return resolveWorkspaceRootForUri(uri);
    }

    /**
     * Resolves the nearest enclosing project root for `uri` bounded by its workspace
     * folder (or `overrideRootUri`), so nested Behave and `pytest-bdd` projects inside
     * a monorepo do not contaminate each other with false ambiguity while co-located
     * mixed projects in the same root still resolve as `ambiguous`.
     */
    private async resolveEnclosingProjectRootUri(
        uri: vscode.Uri,
        overrideRootUri?: vscode.Uri
    ): Promise<vscode.Uri | undefined> {
        if (overrideRootUri) {
            return overrideRootUri;
        }
        const wsRoot = resolveWorkspaceRootForUri(uri);
        if (!wsRoot) {
            return undefined;
        }
        if (uri.scheme !== 'file' || wsRoot.scheme !== 'file') {
            return wsRoot;
        }

        const wsRootResolved = path.resolve(wsRoot.fsPath);
        const caseInsensitiveWs = !isResourceUriCaseSensitive(wsRootResolved);
        const foldWsPath = (p: string): string => (caseInsensitiveWs ? p.toLowerCase() : p);
        const wsRootCmp = foldWsPath(wsRootResolved);
        let current = path.resolve(path.dirname(uri.fsPath));

        for (let depth = 0; depth < MAX_SCAN_DEPTH; depth++) {
            const curCmp = foldWsPath(current);
            if (curCmp === wsRootCmp) {
                return wsRoot;
            }
            if (!curCmp.startsWith(wsRootCmp + path.sep)) {
                return wsRoot;
            }
            if (await hasNestedProjectMarkerAsync(current)) {
                return vscode.Uri.file(current);
            }
            const parent = path.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
        }

        return wsRoot;
    }

    /**
     * Resolves framework routing for `uri` using explicit configuration, static
     * detection evidence, and static `pytest-bdd` bindings through `resolveFeatureFrameworkOwnership`.
     */
    public async resolveRoutingForUri(
        uri: vscode.Uri,
        token?: vscode.CancellationToken,
        options?: { readonly overrideRootUri?: vscode.Uri; readonly explicitFrameworkOverride?: 'auto' | 'behave' | 'pytest-bdd' }
    ): Promise<PytestBddRoutingResult> {
        if (this.disposed || token?.isCancellationRequested) {
            return { decision: 'behave' };
        }

        const rootUri = await this.resolveEnclosingProjectRootUri(uri, options?.overrideRootUri);
        if (!rootUri || token?.isCancellationRequested) {
            return { decision: 'behave' };
        }

        const explicitFramework: 'auto' | 'behave' | 'pytest-bdd' =
            options?.explicitFrameworkOverride ??
            this.configService?.getEffectivePytestConfig(uri).configuredFramework ??
            'auto';

        // Fast path: explicit Behave skips all pytest-bdd indexing
        if (explicitFramework === 'behave') {
            return {
                decision: 'behave',
                confidence: 'explicit',
                source: 'explicit_project_override'
            };
        }

        const snapshot = await this.getOrBuildSnapshot(rootUri, explicitFramework, token);
        if (!snapshot || token?.isCancellationRequested) {
            return { decision: 'behave' };
        }

        if (explicitFramework === 'pytest-bdd') {
            return {
                decision: 'pytest-bdd',
                confidence: 'explicit',
                source: 'explicit_project_override',
                snapshot
            };
        }

        // Auto mode: evaluate ownership strictly via `resolveFeatureFrameworkOwnership`
        if (!snapshot.hasPytestBddEvidence) {
            return { decision: 'behave' };
        }

        const ownership = resolveFeatureFrameworkOwnership(
            ResourceIdentity.getCanonicalUriString(uri),
            [snapshot.projectDescriptor]
        );

        if (ownership.status === 'resolved' && ownership.frameworkId === 'pytest-bdd') {
            return {
                decision: 'pytest-bdd',
                confidence: ownership.confidence,
                source: ownership.source,
                snapshot
            };
        }

        if (ownership.status === 'ambiguous') {
            return {
                decision: 'ambiguous',
                candidateFrameworkIds: ownership.candidateFrameworkIds,
                reasons: ownership.reasons,
                remediation: ownership.remediation,
                snapshot
            };
        }

        return { decision: 'behave' };
    }

    public async getOrBuildSnapshot(
        rootUri: vscode.Uri,
        explicitFramework: 'auto' | 'behave' | 'pytest-bdd' = 'auto',
        token?: vscode.CancellationToken,
        maxRetries: number = 1
    ): Promise<PytestBddProjectIntelligenceSnapshot | undefined> {
        if (this.disposed || token?.isCancellationRequested) {
            return undefined;
        }

        const rootCanonical = ResourceIdentity.getCanonicalUriString(rootUri);
        const currentGenBefore = this.generationByRoot.get(rootCanonical) ?? 0;
        const cached = this.snapshotsByRoot.get(rootCanonical);
        if (cached && cached.explicitFramework === explicitFramework && cached.generation === currentGenBefore) {
            return cached;
        }

        const inFlight = this.inFlightByRoot.get(rootCanonical);
        if (inFlight) {
            const res = await inFlight;
            if (
                res &&
                !this.disposed &&
                !token?.isCancellationRequested &&
                res.explicitFramework === explicitFramework &&
                res.generation === (this.generationByRoot.get(rootCanonical) ?? 0)
            ) {
                return res;
            }
        }

        const expectedGen = this.generationByRoot.get(rootCanonical) ?? 0;
        const buildPromise = this.buildSnapshot(rootUri, rootCanonical, explicitFramework, expectedGen, token);
        this.inFlightByRoot.set(rootCanonical, buildPromise);
        try {
            const snapshot = await buildPromise;
            if (this.disposed || token?.isCancellationRequested) {
                return undefined;
            }
            if (snapshot && (this.generationByRoot.get(rootCanonical) ?? 0) === expectedGen) {
                this.snapshotsByRoot.set(rootCanonical, snapshot);
                return snapshot;
            }
            if (maxRetries > 0 && !this.disposed && !token?.isCancellationRequested) {
                return this.getOrBuildSnapshot(rootUri, explicitFramework, token, maxRetries - 1);
            }
            return undefined;
        } finally {
            if (this.inFlightByRoot.get(rootCanonical) === buildPromise) {
                this.inFlightByRoot.delete(rootCanonical);
            }
        }
    }

    private async buildSnapshot(
        rootUri: vscode.Uri,
        rootCanonical: string,
        explicitFramework: 'auto' | 'behave' | 'pytest-bdd',
        generation: number,
        token?: vscode.CancellationToken
    ): Promise<PytestBddProjectIntelligenceSnapshot | undefined> {
        this.fullBuildCount++;
        const isLocalFileRoot = rootUri.scheme === 'file';
        const rootFsPath = isLocalFileRoot ? rootUri.fsPath : '';
        const openDocs = buildOpenDocumentLookup();
        const resolveChildUri = (rel: string): vscode.Uri =>
            isLocalFileRoot
                ? vscode.Uri.file(path.join(rootFsPath, rel))
                : vscode.Uri.joinPath(rootUri, ...rel.split('/').filter(Boolean));
        const extractRelativePosix = (uri: vscode.Uri): string | undefined => {
            if (isLocalFileRoot && uri.scheme === 'file') {
                return normalizePosixRel(rootFsPath, uri.fsPath);
            }
            if (!ResourceIdentity.isUriUnderRoot(uri, rootUri)) {
                return undefined;
            }
            const rootPath = rootUri.path.endsWith('/') ? rootUri.path : `${rootUri.path}/`;
            if (!uri.path.startsWith(rootPath)) {
                return undefined;
            }
            const rel = uri.path.slice(rootPath.length).replace(/^\/+/, '');
            return rel.length > 0 ? rel : undefined;
        };

        let candidateRelPaths: string[] = [];
        const scopeSnap = this.discoveryService?.getProjectSnapshot(rootUri);
        if (scopeSnap && scopeSnap.initialized) {
            const allUris = [
                ...scopeSnap.features,
                ...scopeSnap.conftests,
                ...scopeSnap.pythonModules,
                ...scopeSnap.configFiles
            ];
            for (const u of allUris) {
                const rel = extractRelativePosix(u);
                if (rel) {
                    candidateRelPaths.push(rel);
                }
            }
            candidateRelPaths = Array.from(new Set(candidateRelPaths)).sort();
        } else if (isLocalFileRoot) {
            const ignoreGlobs = this.discoveryService
                ? this.discoveryService.getIgnoreGlobs(rootUri)
                : (this.configService?.getConfiguration(rootUri)?.behave?.ignoreGlobs ?? []);
            candidateRelPaths = await scanProjectFilesAsync(rootFsPath, rootUri, ignoreGlobs, token);
        } else {
            // Non-file (remote/virtual) workspaces: discover via vscode.workspace.findFiles + open documents without probing local fs
            const ignoreGlobs = this.discoveryService
                ? this.discoveryService.getIgnoreGlobs(rootUri)
                : (this.configService?.getConfiguration(rootUri)?.behave?.ignoreGlobs ?? []);
            const excludeGlob = ignoreGlobs.length > 0 ? `{${ignoreGlobs.join(',')}}` : undefined;
            const patterns = [
                '**/*.feature',
                '**/*.py',
                'pyproject.toml',
                'pytest.ini',
                '.pytest.ini',
                'setup.cfg',
                'tox.ini',
                'requirements*.txt'
            ];
            for (const pattern of patterns) {
                if (token?.isCancellationRequested || candidateRelPaths.length >= MAX_SCAN_FILES) {
                    break;
                }
                try {
                    const found = await vscode.workspace.findFiles(
                        new vscode.RelativePattern(rootUri, pattern),
                        excludeGlob,
                        MAX_SCAN_FILES,
                        token
                    );
                    for (const u of found) {
                        const rel = extractRelativePosix(u);
                        if (rel) {
                            candidateRelPaths.push(rel);
                        }
                    }
                } catch {
                    // Ignore findFiles errors on minimal/unimplemented virtual hosts and fall back to open docs
                }
            }
            for (const doc of vscode.workspace.textDocuments) {
                const rel = extractRelativePosix(doc.uri);
                if (rel) {
                    candidateRelPaths.push(rel);
                }
            }
            candidateRelPaths = Array.from(new Set(candidateRelPaths)).sort().slice(0, MAX_SCAN_FILES);
        }

        if (token?.isCancellationRequested) {
            return undefined;
        }

        // Memoize file reads within a single snapshot build so detection + indexing never double-read disk
        type StaticReadOutcome =
            | { readonly ok: true; readonly content: string }
            | { readonly ok: false; readonly kind: 'missing' | 'permission_denied' | 'error'; readonly error?: string };
        const readMemo = new Map<string, StaticReadOutcome>();
        const readRelOutcome = async (rel: string): Promise<StaticReadOutcome> => {
            const cached = readMemo.get(rel);
            if (cached) {
                return cached;
            }
            const childUri = resolveChildUri(rel);
            const canonical = ResourceIdentity.getCanonicalUriString(childUri);
            const openBuf = openDocs.get(canonical);
            if (openBuf !== undefined) {
                const ok: StaticReadOutcome = { ok: true, content: openBuf };
                readMemo.set(rel, ok);
                return ok;
            }
            if (!isLocalFileRoot) {
                try {
                    const rawBytes = await vscode.workspace.fs.readFile(childUri);
                    if (rawBytes.byteLength > 1_000_000) {
                        const errOut: StaticReadOutcome = {
                            ok: false,
                            kind: 'error',
                            error: `File "${rel}" exceeds maximum static read size.`
                        };
                        readMemo.set(rel, errOut);
                        return errOut;
                    }
                    const ok: StaticReadOutcome = {
                        ok: true,
                        content: Buffer.from(rawBytes).toString('utf8')
                    };
                    readMemo.set(rel, ok);
                    return ok;
                } catch (err: unknown) {
                    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
                    const msg = err instanceof Error ? err.message : String(err ?? '');
                    const out: StaticReadOutcome =
                        code === 'FileNotFound' || code === 'ENOENT' || /FileNotFound|ENOENT/i.test(msg)
                            ? { ok: false, kind: 'missing' }
                            : code === 'NoPermissions' || code === 'EACCES' || code === 'EPERM' || /NoPermissions|EACCES|EPERM/i.test(msg)
                              ? { ok: false, kind: 'permission_denied', error: msg || code }
                              : { ok: false, kind: 'error', error: msg || code || 'Read error' };
                    readMemo.set(rel, out);
                    return out;
                }
            }
            const fullPath = path.join(rootFsPath, rel);
            const res = await readTextFileAsync(fullPath);
            const outcome: StaticReadOutcome = res.ok
                ? { ok: true, content: res.value }
                : res.kind === 'permission_denied'
                  ? { ok: false, kind: 'permission_denied', error: res.message }
                  : res.kind === 'missing'
                    ? { ok: false, kind: 'missing' }
                    : { ok: false, kind: 'error', error: res.message };
            readMemo.set(rel, outcome);
            return outcome;
        };
        const readRelText = async (rel: string): Promise<string | undefined> => {
            const res = await readRelOutcome(rel);
            return res.ok ? res.content : undefined;
        };

        // 1. Static pytest-bdd detection (zero execution)
        const pytestReport = await detectPytestBddStatically(
            {
                workspaceRootCanonicalUri: rootCanonical,
                workspaceRootPath: isLocalFileRoot ? rootFsPath : rootUri.path,
                fileScheme: rootUri.scheme,
                candidateRelativePaths: candidateRelPaths,
                explicitFrameworkOverride: explicitFramework === 'pytest-bdd' ? 'pytest-bdd' : undefined
            },
            {
                readFile: rel => readRelOutcome(rel)
            }
        );

        if (token?.isCancellationRequested) {
            return undefined;
        }

        const hasPytestBddEvidence =
            explicitFramework === 'pytest-bdd' || Boolean(pytestReport?.detected);

        // Fast exit for pure Behave projects when `auto` detects zero pytest-bdd evidence
        if (!hasPytestBddEvidence) {
            const emptyGraph = buildPytestBddBindingGraph({
                projectRootUri: rootCanonical,
                features: [],
                modules: []
            });
            const emptyIndex = buildPytestBddVisibilityIndex({
                projectRootUri: rootCanonical,
                modules: []
            });
            const emptyFixtureIndex = buildPytestBddFixtureIntelligenceIndex(emptyIndex, new Map());
            return Object.freeze({
                projectRootUri: rootUri,
                projectRootCanonicalUri: rootCanonical,
                generation,
                explicitFramework,
                bindingGraph: emptyGraph,
                visibilityIndex: emptyIndex,
                fixtureIndex: emptyFixtureIndex,
                projectDescriptor: Object.freeze({
                    projectRootCanonicalUri: rootCanonical,
                    explicitFramework: explicitFramework === 'auto' ? undefined : explicitFramework
                }),
                featureAstByCanonicalUri: new Map(),
                featureSourcesByCanonicalUri: new Map(),
                moduleSourcesByCanonicalUri: new Map(),
                featureUriByCanonicalUri: new Map(),
                moduleUriByCanonicalUri: new Map(),
                hasPytestBddEvidence: false,
                hasBehaveEvidence: false
            });
        }

        // 2. Read config, feature, and Python files asynchronously
        const configFiles: PytestBddConfigFileInput[] = [];
        const features: PytestBddFeatureInput[] = [];
        const modules: PytestBddModuleInput[] = [];
        const featureAstByCanonicalUri = new Map<string, GherkinDocument>();
        const featureSourcesByCanonicalUri = new Map<string, string>();
        const featureUriByCanonicalUri = new Map<string, vscode.Uri>();
        const moduleUriByCanonicalUri = new Map<string, vscode.Uri>();

        let hasBehaveEvidence = false;
        const behaveReasons: string[] = [];

        for (const rel of candidateRelPaths) {
            if (token?.isCancellationRequested) {
                return undefined;
            }
            const lower = rel.toLowerCase();
            const base = path.posix.basename(lower);

            if (BEHAVE_CONFIG_FILENAMES.has(base)) {
                hasBehaveEvidence = true;
                behaveReasons.push(`Found Behave configuration file '${rel}'.`);
                continue;
            }

            if (PYTEST_CONFIG_FILENAMES.has(base)) {
                const content = await readRelText(rel);
                if (content !== undefined) {
                    configFiles.push({ fileName: rel, content });
                }
                continue;
            }

            if (lower.endsWith('.feature')) {
                const text = await readRelText(rel);
                if (text === undefined) {
                    continue;
                }
                const fileUri = resolveChildUri(rel);
                const canonical = ResourceIdentity.getCanonicalUriString(fileUri);
                const cachedAst = this.featureAstCache.get(canonical);
                let parsedDoc: GherkinDocument | undefined;
                let scenarios: readonly ExtractedFeatureScenarioIdentities[] = [];
                if (cachedAst && cachedAst.text === text) {
                    this.astCacheHits++;
                    parsedDoc = cachedAst.document;
                    scenarios = cachedAst.scenarios;
                } else {
                    this.astCacheMisses++;
                    const parsed = await parseGherkin(text);
                    parsedDoc = parsed.document ?? undefined;
                    if (parsedDoc) {
                        scenarios = extractFeatureIdentitiesFromGherkinDocument(canonical, parsedDoc);
                    }
                    if (this.featureAstCache.size >= MAX_FEATURE_AST_CACHE_ENTRIES) {
                        const oldestKey = this.featureAstCache.keys().next().value;
                        if (oldestKey !== undefined) {
                            this.featureAstCache.delete(oldestKey);
                        }
                    }
                    this.featureAstCache.set(canonical, { text, document: parsedDoc, scenarios });
                }
                if (parsedDoc) {
                    featureAstByCanonicalUri.set(canonical, parsedDoc);
                    featureAstByCanonicalUri.set(canonicalizeResourceUri(canonical), parsedDoc);
                }
                featureSourcesByCanonicalUri.set(canonical, text);
                featureSourcesByCanonicalUri.set(canonicalizeResourceUri(canonical), text);
                featureUriByCanonicalUri.set(canonical, fileUri);
                featureUriByCanonicalUri.set(canonicalizeResourceUri(canonical), fileUri);
                features.push({
                    uri: canonical,
                    relativePath: rel,
                    scenarios
                });
                continue;
            }

            if (lower.endsWith('.py')) {
                const source = await readRelText(rel);
                if (source === undefined) {
                    continue;
                }
                if (base === 'environment.py' && (lower.includes('/features/') || lower.startsWith('features/'))) {
                    hasBehaveEvidence = true;
                    behaveReasons.push(`Found Behave environment file '${rel}'.`);
                } else if (hasStaticBehaveImport(source)) {
                    hasBehaveEvidence = true;
                    behaveReasons.push(`Found static 'behave' import in '${rel}'.`);
                }

                const fileUri = resolveChildUri(rel);
                const canonical = ResourceIdentity.getCanonicalUriString(fileUri);
                moduleUriByCanonicalUri.set(canonical, fileUri);
                moduleUriByCanonicalUri.set(canonicalizeResourceUri(canonical), fileUri);
                modules.push({
                    uri: canonical,
                    relativePath: rel,
                    source
                });
            }
        }

        if (token?.isCancellationRequested) {
            return undefined;
        }

        const bindingGraph = buildPytestBddBindingGraph({
            projectRootUri: rootCanonical,
            configFiles,
            features,
            modules
        });

        const visibilityIndex = buildPytestBddVisibilityIndex({
            projectRootUri: rootCanonical,
            modules,
            allowOutlinePlaceholders: true
        });
        const moduleSourcesByCanonical = new Map<string, string>();
        for (const m of modules) {
            moduleSourcesByCanonical.set(m.uri, m.source);
            moduleSourcesByCanonical.set(canonicalizeResourceUri(m.uri), m.source);
        }
        const fixtureIndex = buildPytestBddFixtureIntelligenceIndex(
            visibilityIndex,
            moduleSourcesByCanonical
        );

        const staticEvidence: FrameworkOperationResult<ProjectDetectionEvidence>[] = [];
        if (pytestReport) {
            staticEvidence.push(okResult('pytest-bdd', toProjectDetectionEvidence(pytestReport)));
        }
        if (hasBehaveEvidence) {
            staticEvidence.push(
                okResult('behave', {
                    frameworkId: 'behave',
                    detected: true,
                    confidence: 'high' as const,
                    reasons: behaveReasons
                })
            );
        }

        const projectDescriptor: FrameworkProjectDescriptor = Object.freeze({
            projectRootCanonicalUri: rootCanonical,
            explicitFramework: explicitFramework === 'auto' ? undefined : explicitFramework,
            staticEvidence: Object.freeze(staticEvidence),
            featureBindings: toFeatureFrameworkBindings(bindingGraph)
        });

        return Object.freeze({
            projectRootUri: rootUri,
            projectRootCanonicalUri: rootCanonical,
            generation,
            explicitFramework,
            bindingGraph,
            visibilityIndex,
            fixtureIndex,
            projectDescriptor,
            featureAstByCanonicalUri,
            featureSourcesByCanonicalUri,
            moduleSourcesByCanonicalUri: moduleSourcesByCanonical,
            featureUriByCanonicalUri,
            moduleUriByCanonicalUri,
            hasPytestBddEvidence,
            hasBehaveEvidence
        });
    }

    /**
     * Resolves the binding state and module visibility scope(s) at `zeroBasedLine`
     * of a `.feature` document.
     */
    public async resolveContextForFeatureLine(
        document: vscode.TextDocument,
        zeroBasedLine: number,
        snapshot: PytestBddProjectIntelligenceSnapshot
    ): Promise<PytestBddFeatureLineContext> {
        const canonical = ResourceIdentity.getCanonicalUriString(document.uri);
        const featureState = getFeatureBindingState(snapshot.bindingGraph, canonical);
        const featureRelativePath =
            featureState?.relativePath ??
            normalizePosixRel(snapshot.projectRootUri.fsPath, document.uri.fsPath) ??
            getUriBaseName(document.uri);

        const cachedSource = snapshot.featureSourcesByCanonicalUri.get(canonical);
        const liveText = document.getText();
        let docAst =
            cachedSource === liveText
                ? snapshot.featureAstByCanonicalUri.get(canonical)
                : undefined;
        if (!docAst) {
            try {
                const parsed = await astRepository.getAST(document);
                if (parsed.document) {
                    docAst = parsed.document;
                }
            } catch {
                // Ignore parse failures while typing
            }
            if (!docAst) {
                docAst = snapshot.featureAstByCanonicalUri.get(canonical);
            }
        }

        const targetLine1 = zeroBasedLine + 1;
        let activeScenarioName: string | undefined;
        let activeScenarioOrdinal: number | undefined;
        let activeRuleName: string | undefined;
        let activeRuleOrdinal: number | undefined;
        let activeOutlineRows: readonly PytestBddOutlineRowInfo[] | undefined;
        let isOnScenarioHeader = false;
        let isInBackground = false;
        const scenariosByRuleKey = new Map<
            string,
            Array<{
                readonly name: string;
                readonly ordinal: number;
                readonly ruleName?: string;
                readonly ruleOrdinal?: number;
                readonly scenarioNode?: any;
            }>
        >();
        const allFeatureScenarios: Array<{
            readonly name: string;
            readonly ordinal: number;
            readonly ruleName?: string;
            readonly ruleOrdinal?: number;
            readonly scenarioNode?: any;
        }> = [];

        if (docAst?.feature?.children) {
            const scenarioOrdinalByScope = new Map<string, number>();
            const ruleOrdinalByName = new Map<string, number>();

            type BlockInfo = {
                kind: 'background' | 'scenario';
                startLine1: number;
                name?: string;
                ordinal?: number;
                ruleName?: string;
                ruleOrdinal?: number;
                scenarioNode?: any;
            };
            const blocks: BlockInfo[] = [];

            const visitScenario = (sc: any, ruleName: string | undefined, ruleOrd: number) => {
                const name = String(sc.name ?? '').trim();
                const key = JSON.stringify([ruleName ?? '', ruleOrd, name]);
                const ord = scenarioOrdinalByScope.get(key) ?? 0;
                scenarioOrdinalByScope.set(key, ord + 1);
                blocks.push({
                    kind: 'scenario',
                    startLine1: sc.location?.line ?? 0,
                    name,
                    ordinal: ord,
                    ...(ruleName !== undefined ? { ruleName, ruleOrdinal: ruleOrd } : {}),
                    scenarioNode: sc
                });
                const scEntry = { name, ordinal: ord, ruleName, ruleOrdinal: ruleOrd, scenarioNode: sc };
                allFeatureScenarios.push(scEntry);
                if (ruleName !== undefined) {
                    const ruleKey = JSON.stringify([ruleName, ruleOrd]);
                    const list = scenariosByRuleKey.get(ruleKey) ?? [];
                    list.push(scEntry);
                    scenariosByRuleKey.set(ruleKey, list);
                }
            };

            for (const child of docAst.feature.children) {
                if (child.background) {
                    blocks.push({
                        kind: 'background',
                        startLine1: child.background.location?.line ?? 0
                    });
                } else if (child.scenario) {
                    visitScenario(child.scenario, undefined, 0);
                } else if (child.rule) {
                    const rName = String(child.rule.name ?? '').trim();
                    const rOrd = ruleOrdinalByName.get(rName) ?? 0;
                    ruleOrdinalByName.set(rName, rOrd + 1);
                    for (const rc of child.rule.children ?? []) {
                        if (rc.background) {
                            blocks.push({
                                kind: 'background',
                                startLine1: rc.background.location?.line ?? 0,
                                ruleName: rName || undefined,
                                ruleOrdinal: rOrd
                            });
                        } else if (rc.scenario) {
                            visitScenario(rc.scenario, rName || undefined, rOrd);
                        }
                    }
                }
            }

            blocks.sort((a, b) => a.startLine1 - b.startLine1);
            let activeBlock: BlockInfo | undefined;
            for (const b of blocks) {
                if (b.startLine1 <= targetLine1) {
                    activeBlock = b;
                } else {
                    break;
                }
            }

            if (activeBlock?.kind === 'background') {
                isInBackground = true;
                activeRuleName = activeBlock.ruleName;
                activeRuleOrdinal = activeBlock.ruleOrdinal;
            } else if (activeBlock?.kind === 'scenario') {
                activeScenarioName = activeBlock.name;
                activeScenarioOrdinal = activeBlock.ordinal;
                activeRuleName = activeBlock.ruleName;
                activeRuleOrdinal = activeBlock.ruleOrdinal;
                isOnScenarioHeader = activeBlock.startLine1 === targetLine1;
                if (activeBlock.scenarioNode) {
                    const extracted = extractScenarioOutlineRows(activeBlock.scenarioNode);
                    if (extracted.rows.length > 0) {
                        activeOutlineRows = extracted.rows;
                    }
                }
            }
        }

        let bindings: readonly PytestBddResolvedScenarioBinding[] = [];
        let backgroundConsumers: PytestBddBackgroundConsumerContext[] | undefined;

        const buildBackgroundConsumers = (
            targetScenarios: ReadonlyArray<{
                readonly name: string;
                readonly ordinal: number;
                readonly ruleName?: string;
                readonly ruleOrdinal?: number;
                readonly scenarioNode?: any;
            }>
        ): {
            readonly mergedBindings: readonly PytestBddResolvedScenarioBinding[];
            readonly consumers: PytestBddBackgroundConsumerContext[];
        } => {
            const seenBindingKeys = new Set<string>();
            const mergedBindings: PytestBddResolvedScenarioBinding[] = [];
            const consumers: PytestBddBackgroundConsumerContext[] = [];
            for (const sc of targetScenarios) {
                const scBindings = getScenarioBindings(
                    snapshot.bindingGraph,
                    canonical,
                    sc.name,
                    sc.ordinal,
                    undefined,
                    sc.ruleName !== undefined
                        ? { ruleName: sc.ruleName, ruleOrdinal: sc.ruleOrdinal }
                        : undefined
                );
                if (scBindings.length === 0) {
                    continue;
                }
                for (const b of scBindings) {
                    const bKey = `${b.moduleCanonicalUri}:${b.navigationRange.startLine}:${b.navigationRange.startCol}`;
                    if (!seenBindingKeys.has(bKey)) {
                        seenBindingKeys.add(bKey);
                        mergedBindings.push(b);
                    }
                }
                const scScopes = Array.from(new Set(scBindings.map(b => b.moduleCanonicalUri))).map(modUri =>
                    this.getCachedModuleScope(snapshot.visibilityIndex, modUri)
                );
                const extracted = sc.scenarioNode
                    ? extractScenarioOutlineRows(sc.scenarioNode, MAX_OUTLINE_ROWS_PER_STEP)
                    : { rows: [], totalRowCount: 0 };
                consumers.push({
                    scopes: Object.freeze(scScopes),
                    bindings: Object.freeze(scBindings),
                    isOutline: Boolean(sc.scenarioNode?.examples && sc.scenarioNode.examples.length > 0),
                    outlineRows: Object.freeze(extracted.rows)
                });
            }
            return { mergedBindings, consumers };
        };

        if (activeScenarioName !== undefined) {
            bindings = getScenarioBindings(
                snapshot.bindingGraph,
                canonical,
                activeScenarioName,
                activeScenarioOrdinal,
                undefined,
                activeRuleName !== undefined
                    ? { ruleName: activeRuleName, ruleOrdinal: activeRuleOrdinal }
                    : undefined
            );
        } else if (isInBackground && activeRuleName !== undefined) {
            const ruleKey = JSON.stringify([activeRuleName, activeRuleOrdinal ?? 0]);
            const ruleScenarios = scenariosByRuleKey.get(ruleKey) ?? [];
            const built = buildBackgroundConsumers(ruleScenarios);
            bindings = built.mergedBindings;
            backgroundConsumers = built.consumers;
        } else if (isInBackground) {
            const built = buildBackgroundConsumers(allFeatureScenarios);
            bindings = built.mergedBindings.length > 0 ? built.mergedBindings : (featureState?.bindings ?? []);
            backgroundConsumers = built.consumers;
        } else if (featureState) {
            bindings = featureState.bindings;
        }

        const uniqueModuleUris = Array.from(new Set(bindings.map(b => b.moduleCanonicalUri)));
        const scopes = uniqueModuleUris.map(modUri =>
            this.getCachedModuleScope(snapshot.visibilityIndex, modUri)
        );

        let bindingState: 'bound' | 'unbound' | 'dynamic_possible' = 'unbound';
        if (bindings.length > 0) {
            bindingState = 'bound';
        } else if (snapshot.bindingGraph.hasDynamicBindings) {
            bindingState = 'dynamic_possible';
        }

        return Object.freeze({
            bindingState,
            featureRelativePath,
            ...(activeScenarioName !== undefined ? { scenarioName: activeScenarioName } : {}),
            ...(activeScenarioOrdinal !== undefined ? { scenarioOrdinal: activeScenarioOrdinal } : {}),
            ...(activeRuleName !== undefined ? { ruleName: activeRuleName } : {}),
            ...(activeRuleOrdinal !== undefined ? { ruleOrdinal: activeRuleOrdinal } : {}),
            isOnScenarioHeader,
            isInBackground,
            ...(activeOutlineRows ? { outlineRows: Object.freeze(activeOutlineRows) } : {}),
            ...(backgroundConsumers && backgroundConsumers.length > 0
                ? { backgroundConsumers: Object.freeze(backgroundConsumers) }
                : {}),
            bindings: Object.freeze(bindings),
            scopes: Object.freeze(scopes)
        });
    }

    // -----------------------------------------------------------------------
    // 1. Completion Provider Routing
    // -----------------------------------------------------------------------

    public async provideCompletions(
        document: vscode.TextDocument,
        position: vscode.Position,
        semanticType: 'given' | 'when' | 'then' | 'step',
        typedText: string,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        token?: vscode.CancellationToken
    ): Promise<vscode.CompletionItem[]> {
        if (token?.isCancellationRequested) {
            return [];
        }

        const lineCtx = await this.resolveContextForFeatureLine(document, position.line, snapshot);
        if (token?.isCancellationRequested) {
            return [];
        }

        const targetKeyword: 'given' | 'when' | 'then' =
            semanticType === 'when' || semanticType === 'then' ? semanticType : 'given';

        const candidateSteps: PytestBddScopedStepDefinition[] = [];
        const isUnboundFallback = lineCtx.scopes.length === 0;

        if (lineCtx.scopes.length > 0) {
            for (const scope of lineCtx.scopes) {
                candidateSteps.push(...scope.visibleSteps);
            }
        } else {
            // Unbound feature authoring fallback: offer steps across project modules, clearly labeled
            for (const mod of Object.values(snapshot.visibilityIndex.modulesByUri)) {
                const modScope = this.getCachedModuleScope(snapshot.visibilityIndex, mod.canonicalUri);
                candidateSteps.push(...modScope.visibleSteps);
            }
        }

        const typedLower = typedText.trim().toLowerCase();
        const itemsByKey = new Map<
            string,
            {
                item: vscode.CompletionItem;
                tierRank: number;
                matchScore: number;
                label: string;
                defs: PytestBddScopedStepDefinition[];
            }
        >();

        for (const scopedDef of candidateSteps) {
            if (token?.isCancellationRequested) {
                return [];
            }
            const dec = scopedDef.compiled.decorator;
            if (semanticType !== 'step' && !isPytestBddKeywordCompatible(dec.type, targetKeyword)) {
                continue;
            }

            let label = dec.pattern;
            let insertText: string | vscode.SnippetString = dec.pattern;
            let badge = dec.parserKind as string;
            const isNonStaticMatcher =
                dec.evaluationStatus === 'custom_parser' ||
                dec.evaluationStatus === 'dynamic' ||
                !scopedDef.compiled.ok;

            if (dec.evaluationStatus === 'custom_parser') {
                badge = `custom: ${dec.customParserName || 'unknown'}`;
                label = dec.pattern;
                insertText = dec.pattern;
            } else if (dec.evaluationStatus === 'dynamic') {
                badge = 'dynamic';
                label = dec.pattern;
                insertText = dec.pattern;
            } else if (dec.parserKind === 'literal') {
                // Default literal parser preserves `{raw_braces}` verbatim!
                label = dec.pattern;
                insertText = dec.pattern;
            } else if (dec.parserKind === 're') {
                const built = buildRegexSnippetAndLabelLocal(dec.pattern);
                label = built.label;
                insertText = built.snippet;
            } else {
                const built = buildParseSnippetAndLabelLocal(dec.pattern);
                label = built.label;
                insertText = built.snippet;
            }

            const labelLower = label.toLowerCase();
            let matchScore = 2;
            if (isNonStaticMatcher) {
                matchScore = 4;
            } else if (!typedLower) {
                matchScore = 2;
            } else if (labelLower === typedLower) {
                matchScore = 0;
            } else if (
                scopedDef.compiled.ok &&
                dec.parserKind !== 'literal' &&
                matchPytestBddStep(scopedDef.compiled, typedText.trim()).matched
            ) {
                matchScore = 0;
            } else if (labelLower.startsWith(typedLower)) {
                matchScore = 1;
            } else if (labelLower.includes(typedLower)) {
                matchScore = 2;
            } else {
                matchScore = 3;
            }

            const dedupeKey = `${label}::${dec.type}::${dec.parserKind}`;
            const existing = itemsByKey.get(dedupeKey);
            if (existing) {
                if (existing.tierRank < scopedDef.tierRank) {
                    // Nearer scope shadows ancestor scope
                    continue;
                }
                if (existing.tierRank === scopedDef.tierRank) {
                    // Preserve same-tier duplicate definitions and disclose ambiguity honestly
                    const alreadyIncluded = existing.defs.some(
                        d =>
                            d.sourceModuleCanonicalUri === scopedDef.sourceModuleCanonicalUri &&
                            d.compiled.decorator.decoratorRange.startLine === dec.decoratorRange.startLine &&
                            d.compiled.decorator.decoratorRange.startCol === dec.decoratorRange.startCol
                    );
                    if (!alreadyIncluded) {
                        existing.defs.push(scopedDef);
                        const unboundSuffix = isUnboundFallback
                            ? lineCtx.bindingState === 'dynamic_possible'
                                ? ' · dynamic binding'
                                : ' · unbound feature'
                            : '';
                        existing.item.detail = `⚠️ Ambiguous (${existing.defs.length} definitions) · (pytest-bdd · ${badge}) @${dec.type}${unboundSuffix}`;
                        const ambMd = createUntrustedMarkdownString();
                        ambMd.appendMarkdown(
                            `> ⚠️ **Ambiguous pytest-bdd Step:** **${existing.defs.length}** definitions share this pattern at the same visibility tier.\n\n`
                        );
                        for (const d of existing.defs) {
                            ambMd.appendMarkdown(`- ${buildSafeInlineCodeSpan(`${d.sourceRelativePath}:${d.compiled.decorator.decoratorRange.startLine + 1}`)}\n`);
                            ambMd.appendCodeblock(formatPytestBddDecoratorPreview(d.compiled.decorator), 'python');
                        }
                        existing.item.documentation = ambMd;
                    }
                    continue;
                }
            }

            let kind = vscode.CompletionItemKind.Function;
            if (dec.type === 'given') kind = vscode.CompletionItemKind.Event;
            else if (dec.type === 'when') kind = vscode.CompletionItemKind.Method;
            else if (dec.type === 'then') kind = vscode.CompletionItemKind.Value;

            const item = new vscode.CompletionItem(label, kind);
            item.insertText = insertText;
            item.filterText = label;
            const unboundSuffix = isUnboundFallback
                ? lineCtx.bindingState === 'dynamic_possible'
                    ? ' · dynamic binding'
                    : ' · unbound feature'
                : '';
            item.detail = `(pytest-bdd · ${badge}) @${dec.type} — ${scopedDef.sourceRelativePath}${unboundSuffix}`;

            const docMd = createUntrustedMarkdownString();
            docMd.appendCodeblock(formatPytestBddDecoratorPreview(dec), 'python');
            if (dec.documentation) {
                docMd.appendMarkdown(`\n\n`);
                docMd.appendCodeblock(dec.documentation, 'text');
            }
            if (dec.evaluationStatus === 'custom_parser' || dec.evaluationStatus === 'dynamic') {
                docMd.appendMarkdown(
                    `\n\n> ℹ️ This definition uses a **${escapeMarkdownText(badge)}** parser/expression and cannot be statically verified.`
                );
            }
            item.documentation = docMd;

            const rankStr = String(scopedDef.tierRank).padStart(3, '0');
            item.sortText = `${matchScore}_${rankStr}_${labelLower}`;

            itemsByKey.set(dedupeKey, {
                item,
                tierRank: scopedDef.tierRank,
                matchScore,
                label,
                defs: [scopedDef]
            });
        }

        const sorted = Array.from(itemsByKey.values()).sort((a, b) => {
            const sa = a.item.sortText ?? '';
            const sb = b.item.sortText ?? '';
            if (sa !== sb) return sa < sb ? -1 : 1;
            return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
        });
        return sorted.map(e => e.item);
    }

    // -----------------------------------------------------------------------
    // 2. Hover Provider Routing
    // -----------------------------------------------------------------------

    public async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        token?: vscode.CancellationToken
    ): Promise<vscode.Hover | undefined> {
        if (token?.isCancellationRequested || isLineInsideDocString(document, position.line)) {
            return undefined;
        }

        const lineCtx = await this.resolveContextForFeatureLine(document, position.line, snapshot);
        if (token?.isCancellationRequested) {
            return undefined;
        }

        // Hover on Scenario / Scenario Outline header -> show pytest-bdd binding info
        if (lineCtx.isOnScenarioHeader) {
            const md = createUntrustedMarkdownString(true);
            if (lineCtx.bindings.length > 0) {
                md.appendMarkdown(`$(link) **pytest-bdd Bound Scenario** (${buildSafeInlineCodeSpan(lineCtx.scenarioName)})\n\n`);
                for (const b of lineCtx.bindings) {
                    const modUri =
                        snapshot.moduleUriByCanonicalUri.get(b.moduleCanonicalUri) ??
                        vscode.Uri.parse(b.moduleCanonicalUri);
                    const line1 = b.navigationRange.startLine + 1;
                    const link = SourceLocationPresenter.formatMarkdownLink(modUri, line1);
                    const label = b.functionName
                        ? `\`@scenario\` **${buildSafeInlineCodeSpan(b.functionName)}**`
                        : `\`scenarios()\` bulk binding`;
                    md.appendMarkdown(`- ${label} — ${link}\n`);
                }
            } else if (lineCtx.bindingState === 'dynamic_possible') {
                md.appendMarkdown(
                    `$(info) **pytest-bdd Binding Uncertain:** Scenario ${buildSafeInlineCodeSpan(lineCtx.scenarioName)} has no static \`@scenario\` / \`scenarios()\` binding, but dynamic binding declarations exist in this project (requires trusted pytest collection).`
                );
            } else {
                md.appendMarkdown(
                    `$(warning) **pytest-bdd Unbound Scenario:** ${buildSafeInlineCodeSpan(lineCtx.scenarioName)} is not statically bound by any \`@scenario(...)\` decorator or \`scenarios(...)\` call in this project.`
                );
            }
            return new vscode.Hover(md, document.lineAt(position.line).range);
        }

        const rawLine = document.lineAt(position.line).text;
        const dialect = dialectService.getDialect(document);
        const match = rawLine.match(dialectService.getStepRegex(dialect));
        if (!match) {
            return undefined;
        }

        const stepText = match[2].trim();
        if (!stepText) {
            return undefined;
        }

        const kwIdx = rawLine.indexOf(match[1]);
        const searchFrom = kwIdx >= 0 ? kwIdx + match[1].length : 0;
        const textIdx = rawLine.indexOf(stepText, searchFrom);
        const stepRange =
            textIdx >= 0
                ? new vscode.Range(position.line, textIdx, position.line, textIdx + stepText.length)
                : new vscode.Range(position.line, 0, position.line, rawLine.length);

        const semanticType = dialectService.resolveDocumentLineSemanticType(document, position.line);
        const effKw: 'given' | 'when' | 'then' =
            semanticType === 'when' || semanticType === 'then' ? semanticType : 'given';

        if (lineCtx.scopes.length === 0) {
            const md = createUntrustedMarkdownString(true);
            if (lineCtx.bindingState === 'dynamic_possible') {
                md.appendMarkdown(
                    `$(info) **pytest-bdd Step Uncertain (Dynamic Binding):** Feature ${buildSafeInlineCodeSpan(lineCtx.featureRelativePath)} has no static binding, and dynamic \`@scenario\` / \`scenarios()\` declarations exist in this project.`
                );
            } else {
                md.appendMarkdown(
                    `$(info) **pytest-bdd Unbound Feature:** Feature ${buildSafeInlineCodeSpan(lineCtx.featureRelativePath)} is not bound to any Python test module, so step visibility scope cannot be resolved statically.`
                );
            }
            return new vscode.Hover(md, stepRange);
        }

        const resolutions: PytestBddScopedStepResolution[] = [];
        if (lineCtx.isInBackground && lineCtx.backgroundConsumers && lineCtx.backgroundConsumers.length > 0) {
            for (const consumer of lineCtx.backgroundConsumers) {
                const consumerCandidates = buildStepEvaluationCandidates(
                    stepText,
                    true,
                    consumer.outlineRows,
                    consumer.isOutline
                );
                const consumerTexts = consumerCandidates
                    .filter(c => !c.hasMissingPlaceholder)
                    .map(c => c.text);
                const effectiveConsumerTexts = consumerTexts.length > 0 ? consumerTexts : [stepText];
                for (const scope of consumer.scopes) {
                    for (const candidateText of effectiveConsumerTexts) {
                        resolutions.push(resolveStepInScope(scope, effKw, candidateText));
                    }
                }
            }
        } else {
            const hoverCandidates = buildStepEvaluationCandidates(
                stepText,
                lineCtx.isInBackground,
                lineCtx.outlineRows ?? []
            );
            const evalTexts = hoverCandidates
                .filter(c => !c.hasMissingPlaceholder)
                .map(c => c.text);
            const effectiveHoverTexts = evalTexts.length > 0 ? evalTexts : [stepText];
            for (const scope of lineCtx.scopes) {
                for (const candidateText of effectiveHoverTexts) {
                    resolutions.push(resolveStepInScope(scope, effKw, candidateText));
                }
            }
        }
        const resolvedMatches = resolutions.flatMap(r => r.matches);
        const shadowedMatches = resolutions.flatMap(r => r.shadowedMatches);
        const isAmbiguous = resolutions.some(r => r.status === 'ambiguous');
        const isUncertain = resolvedMatches.length === 0 && resolutions.some(r => r.status === 'uncertain');

        if (resolvedMatches.length === 0 && !isUncertain) {
            return undefined;
        }

        const md = createUntrustedMarkdownString(true);

        if (isUncertain) {
            const reasons = Array.from(new Set(resolutions.flatMap(r => r.reasons)));
            md.appendMarkdown(`$(info) **pytest-bdd Step Match Uncertain:** ${buildSafeInlineCodeSpan(stepText)}\n\n`);
            for (const reason of reasons.slice(0, 5)) {
                md.appendMarkdown(`- ${escapeMarkdownText(reason)}\n`);
            }
            return new vscode.Hover(md, stepRange);
        }

        const uniqueMatches: typeof resolvedMatches = [];
        const uniqueMatchKeys = new Set<string>();
        for (const m of resolvedMatches) {
            const dec = m.definition.compiled.decorator;
            const defKey = `${m.definition.sourceModuleCanonicalUri}:${dec.decoratorRange.startLine}:${dec.decoratorRange.startCol}`;
            if (!uniqueMatchKeys.has(defKey)) {
                uniqueMatchKeys.add(defKey);
                uniqueMatches.push(m);
            }
        }

        if (isAmbiguous) {
            md.appendMarkdown(
                `> ⚠️ **Ambiguous pytest-bdd Step:** Matches **${uniqueMatches.length}** overlapping definitions at the same visibility tier.\n\n`
            );
        }

        let printedCount = 0;
        for (const m of uniqueMatches) {
            const dec = m.definition.compiled.decorator;
            if (printedCount > 0) {
                md.appendMarkdown(`\n\n---\n\n`);
            }
            printedCount++;

            const modUri =
                snapshot.moduleUriByCanonicalUri.get(m.definition.sourceModuleCanonicalUri) ??
                vscode.Uri.parse(m.definition.sourceModuleCanonicalUri);
            const line1 = dec.decoratorRange.startLine + 1;
            const link = SourceLocationPresenter.formatMarkdownLink(modUri, line1);
            const icon =
                dec.type === 'given'
                    ? 'symbol-event'
                    : dec.type === 'when'
                        ? 'symbol-method'
                        : dec.type === 'then'
                            ? 'symbol-constant'
                            : 'symbol-function';

            md.appendMarkdown(
                `$(${icon}) **${buildSafeInlineCodeSpan(dec.functionName || 'step_impl')}** &nbsp;•&nbsp; $(file) ${link} &nbsp;•&nbsp; $(gear) ${buildSafeInlineCodeSpan(`pytest-bdd · ${dec.parserKind}`)} (${escapeMarkdownText(m.definition.origin)})\n\n`
            );
            md.appendCodeblock(formatPytestBddDecoratorPreview(dec), 'python');

            if (dec.targetFixture) {
                md.appendMarkdown(`\n$(plug) **Provides fixture:** ${buildSafeInlineCodeSpan(dec.targetFixture)}\n`);
            }
            if (m.hasOpaqueExtraTypes) {
                md.appendMarkdown(
                    `\n> ℹ️ **Unverified \`extra_types\`:** ${m.definition.compiled.opaqueExtraTypes.map(t => buildSafeInlineCodeSpan(t)).join(', ')} matched permissively.\n`
                );
            }
            const invalidConvs = m.converterChecks.filter(c => c.status === 'invalid_value');
            if (invalidConvs.length > 0) {
                for (const ic of invalidConvs) {
                    md.appendMarkdown(`\n> ⚠️ **Converter mismatch:** ${escapeMarkdownText(ic.message)}\n`);
                }
            }
            if (dec.documentation) {
                md.appendMarkdown(`\n\n`);
                md.appendCodeblock(dec.documentation, 'text');
            }
        }

        if (shadowedMatches.length > 0) {
            md.appendMarkdown(`\n\n---\n\n_Shadows ${shadowedMatches.length} ancestor definition(s):_ `);
            md.appendMarkdown(
                shadowedMatches
                    .map(s => buildSafeInlineCodeSpan(`${s.definition.sourceRelativePath}:${s.definition.compiled.decorator.decoratorRange.startLine + 1}`))
                    .join(', ')
            );
        }

        return new vscode.Hover(md, stepRange);
    }

    // -----------------------------------------------------------------------
    // 3. Go to Definition Routing
    // -----------------------------------------------------------------------

    public async provideDefinition(
        document: vscode.TextDocument,
        position: vscode.Position,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        token?: vscode.CancellationToken
    ): Promise<vscode.Location[] | null> {
        if (token?.isCancellationRequested || isLineInsideDocString(document, position.line)) {
            return null;
        }

        const lineCtx = await this.resolveContextForFeatureLine(document, position.line, snapshot);
        if (token?.isCancellationRequested) {
            return null;
        }

        // Go to Definition on Scenario / Scenario Outline header -> Python @scenario function or scenarios() call
        if (lineCtx.isOnScenarioHeader && lineCtx.bindings.length > 0) {
            return lineCtx.bindings.map(b => {
                const modUri =
                    snapshot.moduleUriByCanonicalUri.get(b.moduleCanonicalUri) ??
                    vscode.Uri.parse(b.moduleCanonicalUri);
                return new vscode.Location(modUri, spanToVsCodeRange(b.navigationRange));
            });
        }

        const rawLine = document.lineAt(position.line).text;
        const dialect = dialectService.getDialect(document);
        const match = rawLine.match(dialectService.getStepRegex(dialect));
        if (!match) {
            return null;
        }

        const stepText = match[2].trim();
        if (!stepText || lineCtx.scopes.length === 0) {
            return null;
        }

        const semanticType = dialectService.resolveDocumentLineSemanticType(document, position.line);
        const effKw: 'given' | 'when' | 'then' =
            semanticType === 'when' || semanticType === 'then' ? semanticType : 'given';

        const locations: vscode.Location[] = [];
        const seen = new Set<string>();

        const collectMatches = (
            targetScopes: readonly PytestBddModuleVisibilityScope[],
            texts: readonly string[]
        ) => {
            for (const scope of targetScopes) {
                for (const candidateText of texts) {
                    const res = resolveStepInScope(scope, effKw, candidateText);
                    for (const m of res.matches) {
                        const dec = m.definition.compiled.decorator;
                        const key = `${m.definition.sourceModuleCanonicalUri}:${dec.decoratorRange.startLine}:${dec.decoratorRange.startCol}`;
                        if (seen.has(key)) {
                            continue;
                        }
                        seen.add(key);
                        const modUri =
                            snapshot.moduleUriByCanonicalUri.get(m.definition.sourceModuleCanonicalUri) ??
                            vscode.Uri.parse(m.definition.sourceModuleCanonicalUri);
                        locations.push(new vscode.Location(modUri, spanToVsCodeRange(dec.decoratorRange)));
                    }
                }
            }
        };

        if (lineCtx.isInBackground && lineCtx.backgroundConsumers && lineCtx.backgroundConsumers.length > 0) {
            for (const consumer of lineCtx.backgroundConsumers) {
                const consumerCandidates = buildStepEvaluationCandidates(
                    stepText,
                    true,
                    consumer.outlineRows,
                    consumer.isOutline
                );
                const consumerTexts = consumerCandidates
                    .filter(c => !c.hasMissingPlaceholder)
                    .map(c => c.text);
                collectMatches(consumer.scopes, consumerTexts.length > 0 ? consumerTexts : [stepText]);
            }
        } else {
            const defCandidates = buildStepEvaluationCandidates(
                stepText,
                lineCtx.isInBackground,
                lineCtx.outlineRows ?? []
            );
            const evalDefTexts = defCandidates
                .filter(c => !c.hasMissingPlaceholder)
                .map(c => c.text);
            collectMatches(lineCtx.scopes, evalDefTexts.length > 0 ? evalDefTexts : [stepText]);
        }

        return locations.length > 0 ? locations : null;
    }

    // -----------------------------------------------------------------------
    // 3b. Python Fixture Intelligence (Hover, Definition & References)
    // -----------------------------------------------------------------------

    private formatFixtureClassificationHover(
        classification: PytestBddParameterClassification,
        snapshot: PytestBddProjectIntelligenceSnapshot
    ): vscode.MarkdownString {
        const md = createUntrustedMarkdownString(true);

        if (classification.role === 'parser_argument') {
            const kinds = classification.parserKinds.map(k => buildSafeInlineCodeSpan(`pytest-bdd · ${k}`)).join(', ');
            md.appendMarkdown(`$(symbol-parameter) **Parser Argument** ${buildSafeInlineCodeSpan(classification.paramName)} &nbsp;•&nbsp; ${kinds}\n\n`);
            if (classification.converter) {
                md.appendMarkdown(
                    `$(symbol-operator) **Converter:** ${buildSafeInlineCodeSpan(classification.converter.expression || classification.converter.kind)} (${escapeMarkdownText(classification.converter.kind)})\n\n`
                );
            }
            if (classification.stepPatterns.length > 0) {
                md.appendMarkdown(`Extracted from step pattern: ${buildSafeInlineCodeSpan(classification.stepPatterns[0])}`);
            }
            return md;
        }

        if (classification.role === 'gherkin_special') {
            md.appendMarkdown(`$(table) **Gherkin Special Fixture** ${buildSafeInlineCodeSpan(classification.paramName)}\n\n${escapeMarkdownText(classification.description)}`);
            return md;
        }

        if (classification.status === 'resolved') {
            const p = classification.producer;
            const meta = classification.producerMetadata;
            const tf = classification.targetFixtureProducer;

            const badges: string[] = [];
            if (tf) {
                badges.push('`target_fixture`');
            } else if (p.origin === 'builtin') {
                badges.push('`built-in`');
            } else {
                badges.push(`scope: ${buildSafeInlineCodeSpan(meta?.scope ?? p.scope ?? 'function')}`);
                if (meta?.autouse || p.autouse) {
                    badges.push('`autouse`');
                }
                if (meta?.isYieldFixture) {
                    badges.push('`yield`');
                }
                if (meta?.isParametrized) {
                    badges.push('`parametrized`');
                }
                if (meta?.aliasName) {
                    badges.push(`alias for ${buildSafeInlineCodeSpan(meta.functionName)}`);
                }
            }

            let locationPart = '';
            if (p.sourceModuleCanonicalUri) {
                const modUri =
                    snapshot.moduleUriByCanonicalUri.get(p.sourceModuleCanonicalUri) ??
                    vscode.Uri.parse(p.sourceModuleCanonicalUri);
                const line1 =
                    (tf?.targetFixtureSpan?.startLine ??
                        meta?.nameSpan.startLine ??
                        p.functionRange?.startLine ??
                        p.decoratorRange?.startLine ??
                        0) + 1;
                locationPart = ` &nbsp;•&nbsp; $(file) ${SourceLocationPresenter.formatMarkdownLink(modUri, line1)}`;
            }

            md.appendMarkdown(
                `$(plug) **pytest Fixture** ${buildSafeInlineCodeSpan(p.name)}${locationPart} &nbsp;•&nbsp; ${badges.join(' · ')}\n\n`
            );

            if (tf) {
                md.appendMarkdown(
                    `Produced by ${buildSafeInlineCodeSpan(`@${tf.stepType}`)} step ${buildSafeInlineCodeSpan(tf.stepPattern)} (${buildSafeInlineCodeSpan(tf.functionName || 'step_impl')}).\n\n`
                );
            }
            if (classification.dependencies.length > 0) {
                md.appendMarkdown(
                    `**Depends on:** ${classification.dependencies.map(d => buildSafeInlineCodeSpan(d)).join(', ')}\n\n`
                );
            }
            if (classification.scopeMismatchWarning) {
                md.appendMarkdown(`> ⚠️ ${escapeMarkdownText(classification.scopeMismatchWarning)}\n\n`);
            }
            if (classification.shadowedDefinitions.length > 0) {
                const shadowedText = classification.shadowedDefinitions
                    .map(s =>
                        s.sourceRelativePath
                            ? buildSafeInlineCodeSpan(`${s.sourceRelativePath}:${(s.functionRange?.startLine ?? 0) + 1}`)
                            : buildSafeInlineCodeSpan(s.origin)
                    )
                    .join(', ');
                md.appendMarkdown(`_Shadows:_ ${shadowedText}\n\n`);
            }
            if (classification.hasDynamicInjection) {
                md.appendMarkdown(`> ℹ️ Dynamic fixture injection (\`getfixturevalue\` / dynamic \`usefixtures\`) is present; runtime overrides cannot be statically guaranteed.\n`);
            }
            return md;
        }

        if (classification.status === 'unknown_plugin_fixture') {
            md.appendMarkdown(`$(info) **Uncertain Plugin Fixture** ${buildSafeInlineCodeSpan(classification.paramName)}\n\n${escapeMarkdownText(classification.reason)}`);
            return md;
        }

        if (classification.status === 'uncertain') {
            md.appendMarkdown(`$(info) **Uncertain Parameter / Fixture** ${buildSafeInlineCodeSpan(classification.paramName)}\n\n${escapeMarkdownText(classification.reason)}`);
            return md;
        }

        md.appendMarkdown(`$(warning) **Unresolved Fixture** ${buildSafeInlineCodeSpan(classification.paramName)}\n\n${escapeMarkdownText(classification.reason)}`);
        return md;
    }

    public async providePythonHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        token?: vscode.CancellationToken
    ): Promise<vscode.Hover | undefined> {
        if (token?.isCancellationRequested) {
            return undefined;
        }
        const canonical = ResourceIdentity.getCanonicalUriString(document.uri);
        const inspection = inspectPositionInPythonModule(
            snapshot.fixtureIndex,
            canonical,
            position.line,
            position.character
        );
        if (!inspection) {
            return undefined;
        }

        if (inspection.kind === 'parameter') {
            return new vscode.Hover(
                this.formatFixtureClassificationHover(inspection.classification, snapshot),
                spanToVsCodeRange(inspection.classification.paramSpan)
            );
        }

        if (inspection.kind === 'usefixtures_reference') {
            return new vscode.Hover(
                this.formatFixtureClassificationHover(inspection.classification, snapshot),
                spanToVsCodeRange(inspection.ref.span)
            );
        }

        if (inspection.kind === 'target_fixture_declaration') {
            const p = inspection.producer;
            const md = createUntrustedMarkdownString(true);
            md.appendMarkdown(
                `$(plug) **pytest-bdd \`target_fixture\` Producer** ${buildSafeInlineCodeSpan(p.name)} &nbsp;•&nbsp; **${inspection.consumerCount}** static consumer(s)\n\n`
            );
            md.appendMarkdown(`Injected after ${buildSafeInlineCodeSpan(`@${p.stepType}`)} step ${buildSafeInlineCodeSpan(p.stepPattern)}.\n\n`);
            if (inspection.shadowedDefinitions.length > 0) {
                md.appendMarkdown(
                    `_Overrides:_ ${inspection.shadowedDefinitions.map(s => buildSafeInlineCodeSpan(s.sourceRelativePath ?? s.origin)).join(', ')}`
                );
            }
            return new vscode.Hover(md, spanToVsCodeRange(p.targetFixtureSpan ?? p.decoratorRange));
        }

        const fx = inspection.fixture;
        const badges = [`scope: ${buildSafeInlineCodeSpan(fx.scope)}`];
        if (fx.autouse) badges.push('`autouse`');
        if (fx.isYieldFixture) badges.push('`yield`');
        if (fx.isParametrized) badges.push('`parametrized`');
        if (fx.aliasName) badges.push(`alias for ${buildSafeInlineCodeSpan(fx.functionName)}`);

        const md = createUntrustedMarkdownString(true);
        md.appendMarkdown(
            `$(plug) **pytest Fixture Declaration** ${buildSafeInlineCodeSpan(fx.name)} &nbsp;•&nbsp; ${badges.join(' · ')} &nbsp;•&nbsp; **${inspection.consumerCount}** static consumer(s)\n\n`
        );
        if (fx.dependencies.length > 0) {
            md.appendMarkdown(`**Depends on:** ${fx.dependencies.map(d => buildSafeInlineCodeSpan(d)).join(', ')}\n\n`);
        }
        if (inspection.shadowedDefinitions.length > 0) {
            md.appendMarkdown(
                `_Shadows:_ ${inspection.shadowedDefinitions.map(s => buildSafeInlineCodeSpan(s.sourceRelativePath ?? s.origin)).join(', ')}\n\n`
            );
        }
        if (fx.hasDynamicInjection) {
            md.appendMarkdown(`> ℹ️ Uses dynamic \`request.getfixturevalue(...)\` injection.`);
        }
        return new vscode.Hover(md, spanToVsCodeRange(fx.nameSpan));
    }

    public async providePythonDefinition(
        document: vscode.TextDocument,
        position: vscode.Position,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        token?: vscode.CancellationToken
    ): Promise<vscode.Location[] | null> {
        if (token?.isCancellationRequested) {
            return null;
        }
        const canonical = ResourceIdentity.getCanonicalUriString(document.uri);
        const inspection = inspectPositionInPythonModule(
            snapshot.fixtureIndex,
            canonical,
            position.line,
            position.character
        );
        if (!inspection) {
            return null;
        }

        if (inspection.kind === 'parameter') {
            const cls = inspection.classification;
            if (cls.role === 'parser_argument') {
                return [new vscode.Location(document.uri, spanToVsCodeRange(cls.decoratorRange))];
            }
            if (cls.role === 'fixture' && cls.status === 'resolved' && cls.producer.sourceModuleCanonicalUri) {
                const modUri =
                    snapshot.moduleUriByCanonicalUri.get(cls.producer.sourceModuleCanonicalUri) ??
                    vscode.Uri.parse(cls.producer.sourceModuleCanonicalUri);
                const targetSpan =
                    cls.targetFixtureProducer?.targetFixtureSpan ??
                    cls.targetFixtureProducer?.decoratorRange ??
                    cls.producerMetadata?.nameSpan ??
                    cls.producer.functionRange ??
                    cls.producer.decoratorRange;
                if (targetSpan) {
                    return [new vscode.Location(modUri, spanToVsCodeRange(targetSpan))];
                }
            }
            return null;
        }

        if (inspection.kind === 'usefixtures_reference') {
            const cls = inspection.classification;
            if (cls.status === 'resolved' && cls.producer.sourceModuleCanonicalUri) {
                const modUri =
                    snapshot.moduleUriByCanonicalUri.get(cls.producer.sourceModuleCanonicalUri) ??
                    vscode.Uri.parse(cls.producer.sourceModuleCanonicalUri);
                const targetSpan =
                    cls.targetFixtureProducer?.targetFixtureSpan ??
                    cls.producerMetadata?.nameSpan ??
                    cls.producer.functionRange ??
                    cls.producer.decoratorRange;
                if (targetSpan) {
                    return [new vscode.Location(modUri, spanToVsCodeRange(targetSpan))];
                }
            }
            return null;
        }

        return null;
    }

    // -----------------------------------------------------------------------
    // 4. Find References Routing (both `.py` and `.feature`)
    // -----------------------------------------------------------------------

    public async provideReferences(
        document: vscode.TextDocument,
        position: vscode.Position,
        context: vscode.ReferenceContext,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        token?: vscode.CancellationToken
    ): Promise<vscode.Location[] | null> {
        if (token?.isCancellationRequested) {
            return null;
        }

        const isPython = document.languageId === 'python' || isPythonResourceUri(document.uri);
        const targetDefKeys = new Set<string>();
        const targetDeclLocations: vscode.Location[] = [];

        if (isPython) {
            const modCanonical = ResourceIdentity.getCanonicalUriString(document.uri);

            // First check whether cursor is on a fixture declaration, target_fixture, fixture parameter, or usefixtures ref
            const inspection = inspectPositionInPythonModule(
                snapshot.fixtureIndex,
                modCanonical,
                position.line,
                position.character
            );
            if (inspection) {
                let targetFixtureName: string | undefined;
                let producerModuleCanonical: string | undefined;

                if (inspection.kind === 'fixture_declaration') {
                    targetFixtureName = inspection.fixture.name;
                    producerModuleCanonical = inspection.sourceModuleCanonicalUri;
                } else if (inspection.kind === 'target_fixture_declaration') {
                    targetFixtureName = inspection.producer.name;
                    producerModuleCanonical = inspection.producer.sourceModuleCanonicalUri;
                } else if (
                    inspection.kind === 'parameter' &&
                    inspection.classification.role === 'fixture' &&
                    inspection.classification.status === 'resolved'
                ) {
                    targetFixtureName = inspection.classification.producer.name;
                    producerModuleCanonical = inspection.classification.producer.sourceModuleCanonicalUri;
                } else if (
                    inspection.kind === 'usefixtures_reference' &&
                    inspection.classification.status === 'resolved'
                ) {
                    targetFixtureName = inspection.classification.producer.name;
                    producerModuleCanonical = inspection.classification.producer.sourceModuleCanonicalUri;
                }

                if (targetFixtureName) {
                    const fxRefs = findPytestBddFixtureReferences(
                        snapshot.fixtureIndex,
                        targetFixtureName,
                        producerModuleCanonical,
                        context.includeDeclaration
                    );
                    return fxRefs.map(ref => {
                        const modUri =
                            snapshot.moduleUriByCanonicalUri.get(ref.moduleCanonicalUri) ??
                            vscode.Uri.parse(ref.moduleCanonicalUri);
                        return new vscode.Location(modUri, spanToVsCodeRange(ref.span));
                    });
                }
            }

            const indexedMod =
                snapshot.visibilityIndex.modulesByUri[modCanonical] ??
                snapshot.visibilityIndex.modulesByUri[canonicalizeResourceUri(modCanonical)];
            if (!indexedMod) {
                return null;
            }
            for (const compiled of indexedMod.compiledSteps) {
                const dec = compiled.decorator;
                const decRange = spanToVsCodeRange(dec.decoratorRange);
                const fnRange = dec.functionRange ? spanToVsCodeRange(dec.functionRange) : undefined;
                if (decRange.contains(position) || (fnRange && fnRange.contains(position))) {
                    const key = `${modCanonical}:${dec.decoratorRange.startLine}:${dec.decoratorRange.startCol}`;
                    targetDefKeys.add(key);
                    targetDeclLocations.push(new vscode.Location(document.uri, decRange));
                }
            }
        } else {
            if (isLineInsideDocString(document, position.line)) {
                return null;
            }
            const lineCtx = await this.resolveContextForFeatureLine(document, position.line, snapshot);
            if (token?.isCancellationRequested) {
                return null;
            }
            const rawLine = document.lineAt(position.line).text;
            const dialect = dialectService.getDialect(document);
            const match = rawLine.match(dialectService.getStepRegex(dialect));
            if (!match || lineCtx.scopes.length === 0) {
                return null;
            }
            const stepText = match[2].trim();
            const semanticType = dialectService.resolveDocumentLineSemanticType(document, position.line);
            const effKw: 'given' | 'when' | 'then' =
                semanticType === 'when' || semanticType === 'then' ? semanticType : 'given';

            const refCandidates = buildStepEvaluationCandidates(
                stepText,
                lineCtx.isInBackground,
                lineCtx.outlineRows ?? []
            );
            const evalRefTexts = refCandidates
                .filter(c => !c.hasMissingPlaceholder)
                .map(c => c.text);
            const effectiveRefTexts = evalRefTexts.length > 0 ? evalRefTexts : [stepText];

            for (const scope of lineCtx.scopes) {
                for (const candidateText of effectiveRefTexts) {
                    const res = resolveStepInScope(scope, effKw, candidateText);
                    for (const m of res.matches) {
                        const dec = m.definition.compiled.decorator;
                        const key = `${m.definition.sourceModuleCanonicalUri}:${dec.decoratorRange.startLine}:${dec.decoratorRange.startCol}`;
                        if (!targetDefKeys.has(key)) {
                            targetDefKeys.add(key);
                            const modUri =
                                snapshot.moduleUriByCanonicalUri.get(m.definition.sourceModuleCanonicalUri) ??
                                vscode.Uri.parse(m.definition.sourceModuleCanonicalUri);
                            targetDeclLocations.push(
                                new vscode.Location(modUri, spanToVsCodeRange(dec.decoratorRange))
                            );
                        }
                    }
                }
            }
        }

        if (targetDefKeys.size === 0 || token?.isCancellationRequested) {
            return null;
        }

        const locations: vscode.Location[] = [];
        const seenLocs = new Set<string>();
        const addLoc = (uri: vscode.Uri, range: vscode.Range) => {
            const k = `${ResourceIdentity.getCanonicalUriString(uri)}:${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`;
            if (!seenLocs.has(k)) {
                seenLocs.add(k);
                locations.push(new vscode.Location(uri, range));
            }
        };

        if (context.includeDeclaration) {
            for (const declLoc of targetDeclLocations) {
                addLoc(declLoc.uri, declLoc.range);
            }
        }

        // Scan all bound features in the same project and match steps strictly within each bound scope
        const scopeCache = new Map<string, PytestBddModuleVisibilityScope>();
        const getScope = (modCanonical: string): PytestBddModuleVisibilityScope => {
            let s = scopeCache.get(modCanonical);
            if (!s) {
                s = resolveModuleVisibilityScope(snapshot.visibilityIndex, modCanonical);
                scopeCache.set(modCanonical, s);
            }
            return s;
        };

        const openFeatureDocsByCanonical = new Map<string, vscode.TextDocument>();
        for (const doc of vscode.workspace.textDocuments) {
            if (!doc.isClosed && (doc.languageId === 'feature' || doc.languageId === 'gherkin')) {
                const docCanon = ResourceIdentity.getCanonicalUriString(doc.uri);
                openFeatureDocsByCanonical.set(docCanon, doc);
                openFeatureDocsByCanonical.set(canonicalizeResourceUri(docCanon), doc);
            }
        }

        for (const [featureCanonical, featureState] of Object.entries(snapshot.bindingGraph.featuresByUri)) {
            if (token?.isCancellationRequested) {
                return null;
            }
            if (!featureState.runnable) {
                continue;
            }
            const featureUri = snapshot.featureUriByCanonicalUri.get(featureCanonical);
            if (!featureUri) {
                continue;
            }
            let docAst = snapshot.featureAstByCanonicalUri.get(featureCanonical);
            let featureSource = snapshot.featureSourcesByCanonicalUri.get(featureCanonical);
            const liveOpenDoc =
                openFeatureDocsByCanonical.get(featureCanonical) ??
                openFeatureDocsByCanonical.get(canonicalizeResourceUri(featureCanonical));
            if (liveOpenDoc && typeof liveOpenDoc.getText === 'function') {
                const liveText = liveOpenDoc.getText();
                if (liveText !== featureSource) {
                    featureSource = liveText;
                    try {
                        const parsed = await astRepository.getAST(liveOpenDoc);
                        if (parsed.document) {
                            docAst = parsed.document;
                        }
                    } catch {
                        // Fall back to snapshot AST if unsaved buffer has syntax errors
                    }
                }
            }
            if (!docAst?.feature) {
                continue;
            }
            const featureLines = featureSource !== undefined ? featureSource.split(/\r?\n/) : undefined;

            const checkStepsAgainstScopes = (
                rawSteps: readonly Step[],
                scopes: readonly PytestBddModuleVisibilityScope[],
                scenarioNode?: any
            ) => {
                if (scopes.length === 0) {
                    return;
                }
                const effSteps = resolveEffectiveGherkinStepKeywords(
                    rawSteps.map(s => ({ keyword: s.keyword, text: s.text, keywordType: s.keywordType }))
                );
                const outlineRows = scenarioNode
                    ? extractScenarioOutlineRows(scenarioNode).rows
                    : [];
                const isBackground = scenarioNode === undefined;

                for (let idx = 0; idx < rawSteps.length; idx++) {
                    const step = rawSteps[idx];
                    const eff = effSteps[idx];
                    const candidates = buildStepEvaluationCandidates(
                        eff.text.trim(),
                        isBackground,
                        outlineRows
                    );
                    let matched = false;
                    for (const candidate of candidates) {
                        if (candidate.hasMissingPlaceholder) {
                            continue;
                        }
                        for (const scope of scopes) {
                            const res = resolveStepInScope(scope, eff.effectiveKeyword, candidate.text);
                            const hits = res.matches.some(m => {
                                const d = m.definition.compiled.decorator;
                                const k = `${m.definition.sourceModuleCanonicalUri}:${d.decoratorRange.startLine}:${d.decoratorRange.startCol}`;
                                return targetDefKeys.has(k);
                            });
                            if (hits) {
                                matched = true;
                                break;
                            }
                        }
                        if (matched) {
                            break;
                        }
                    }
                    if (matched) {
                        const line0 = Math.max(0, step.location.line - 1);
                        const lineText = featureLines?.[line0];
                        const range =
                            lineText !== undefined
                                ? resolveLineTokenRange(
                                      lineText,
                                      line0,
                                      `${step.keyword}${step.text}`,
                                      step.location.column
                                  )
                                : new vscode.Range(
                                      line0,
                                      Math.max(0, (step.location.column ?? 1) - 1),
                                      line0,
                                      Math.max(0, (step.location.column ?? 1) - 1) +
                                          step.keyword.length +
                                          step.text.length
                                  );
                        addLoc(featureUri, range);
                    }
                }
            };

            const featureScopes = featureState.boundModuleUris.map(getScope);
            const scenarioOrdByScope = new Map<string, number>();
            const ruleOrdByName = new Map<string, number>();

            const resolveScenarioScopes = (sc: any, ruleName: string | undefined, ruleOrd: number) => {
                const name = String(sc.name ?? '').trim();
                const ordKey = JSON.stringify([ruleName ?? '', ruleOrd, name]);
                const ord = scenarioOrdByScope.get(ordKey) ?? 0;
                scenarioOrdByScope.set(ordKey, ord + 1);

                const scBindings = getScenarioBindings(
                    snapshot.bindingGraph,
                    featureCanonical,
                    name,
                    ord,
                    undefined,
                    ruleName !== undefined ? { ruleName, ruleOrdinal: ruleOrd } : undefined
                );
                if (scBindings.length === 0) {
                    return [];
                }
                return Array.from(new Set(scBindings.map(b => b.moduleCanonicalUri))).map(getScope);
            };

            for (const child of docAst.feature.children ?? []) {
                if (child.background) {
                    checkStepsAgainstScopes(child.background.steps ?? [], featureScopes);
                } else if (child.scenario) {
                    const scScopes = resolveScenarioScopes(child.scenario, undefined, 0);
                    checkStepsAgainstScopes(child.scenario.steps ?? [], scScopes, child.scenario);
                } else if (child.rule) {
                    const rName = String(child.rule.name ?? '').trim();
                    const rOrd = ruleOrdByName.get(rName) ?? 0;
                    ruleOrdByName.set(rName, rOrd + 1);
                    const ruleModuleUris = new Set<string>();
                    const pendingRuleScenarios: Array<{ readonly sc: any; readonly scopes: readonly PytestBddModuleVisibilityScope[] }> = [];
                    const ruleBackgrounds: any[] = [];
                    for (const rc of child.rule.children ?? []) {
                        if (rc.background) {
                            ruleBackgrounds.push(rc.background);
                        } else if (rc.scenario) {
                            const scScopes = resolveScenarioScopes(rc.scenario, rName || undefined, rOrd);
                            for (const s of scScopes) {
                                ruleModuleUris.add(s.moduleCanonicalUri);
                            }
                            pendingRuleScenarios.push({ sc: rc.scenario, scopes: scScopes });
                        }
                    }
                    const ruleScopes = Array.from(ruleModuleUris).map(getScope);
                    for (const bg of ruleBackgrounds) {
                        checkStepsAgainstScopes(bg.steps ?? [], ruleScopes);
                    }
                    for (const entry of pendingRuleScenarios) {
                        checkStepsAgainstScopes(entry.sc.steps ?? [], entry.scopes, entry.sc);
                    }
                }
            }
        }

        return locations;
    }

    // -----------------------------------------------------------------------
    // 5. Diagnostics / Linter Routing
    // -----------------------------------------------------------------------

    public async provideStepDiagnostics(
        document: vscode.TextDocument,
        gherkinDocument: GherkinDocument,
        routing: Extract<PytestBddRoutingResult, { decision: 'pytest-bdd' | 'ambiguous' }>,
        diagnostics: vscode.Diagnostic[],
        isStale?: () => boolean
    ): Promise<void> {
        if (!gherkinDocument.feature || isStale?.()) {
            return;
        }

        const featureLine0 = Math.max(0, (gherkinDocument.feature.location?.line ?? 1) - 1);
        const featureLineRange = document.lineAt(Math.min(featureLine0, Math.max(0, document.lineCount - 1))).range;

        if (routing.decision === 'ambiguous') {
            const diag = new RuleDiagnostic(
                featureLineRange,
                `ℹ️ Ambiguous BDD framework ownership (${routing.candidateFrameworkIds.join(' vs ')}): ${routing.remediation}`,
                vscode.DiagnosticSeverity.Information,
                'framework-ownership-ambiguous',
                document.version
            );
            diag.source = 'Gherkin Definition';
            diagnostics.push(diag);
            return;
        }

        const snapshot = routing.snapshot;
        const featureCanonical = ResourceIdentity.getCanonicalUriString(document.uri);
        const featureState = getFeatureBindingState(snapshot.bindingGraph, featureCanonical);

        // Unbound feature: emit ONE clear informational diagnostic on Feature line, NEVER false undefined-steps
        if (!featureState || featureState.status === 'unbound') {
            const isDynamicPossible =
                featureState?.mayBeBoundDynamically || snapshot.bindingGraph.hasDynamicBindings;
            const msg = isDynamicPossible
                ? `ℹ️ pytest-bdd feature '${featureState?.relativePath ?? path.basename(document.uri.fsPath)}' has no static @scenario/scenarios() binding, but dynamic binding declarations exist (requires trusted pytest collection).`
                : `ℹ️ pytest-bdd feature '${featureState?.relativePath ?? path.basename(document.uri.fsPath)}' is not bound by any @scenario(...) decorator or scenarios(...) call in this project.`;
            const diag = new RuleDiagnostic(
                featureLineRange,
                msg,
                vscode.DiagnosticSeverity.Information,
                'pytest-bdd-unbound-feature',
                document.version
            );
            diag.source = 'Gherkin Definition';
            diagnostics.push(diag);
            return;
        }

        const scopeCache = new Map<string, PytestBddModuleVisibilityScope>();
        const getScope = (modCanonical: string): PytestBddModuleVisibilityScope => {
            let s = scopeCache.get(modCanonical);
            if (!s) {
                s = resolveModuleVisibilityScope(snapshot.visibilityIndex, modCanonical);
                scopeCache.set(modCanonical, s);
            }
            return s;
        };

        const evaluateStepsInScopes = (
            rawSteps: readonly Step[],
            scopes: readonly PytestBddModuleVisibilityScope[],
            bindings: readonly PytestBddResolvedScenarioBinding[],
            scenarioNode?: any,
            scenarioMeta?: { readonly name: string; readonly ordinal: number },
            backgroundConsumers?: readonly PytestBddBackgroundConsumerContext[]
        ) => {
            const effSteps = resolveEffectiveGherkinStepKeywords(
                rawSteps.map(s => ({ keyword: s.keyword, text: s.text, keywordType: s.keywordType }))
            );

            // Prepare Scenario Outline rows (bounded to MAX_OUTLINE_ROWS_PER_STEP)
            const extractedOutline = scenarioNode
                ? extractScenarioOutlineRows(scenarioNode, MAX_OUTLINE_ROWS_PER_STEP)
                : { rows: [], totalRowCount: 0 };
            const outlineRows = extractedOutline.rows;
            if (scenarioNode && extractedOutline.totalRowCount > MAX_OUTLINE_ROWS_PER_STEP) {
                const scLine0 = Math.max(0, (scenarioNode.location?.line ?? 1) - 1);
                if (scLine0 < document.lineCount) {
                    const boundDiag = new RuleDiagnostic(
                        document.lineAt(scLine0).range,
                        `ℹ️ Incomplete Scenario Outline analysis: evaluated the first ${MAX_OUTLINE_ROWS_PER_STEP} of ${extractedOutline.totalRowCount} Examples rows.`,
                        vscode.DiagnosticSeverity.Information,
                        'incomplete-outline-analysis',
                        document.version
                    );
                    boundDiag.source = 'Gherkin Definition';
                    diagnostics.push(boundDiag);
                }
            }

            const destination = resolvePytestBddGenerationDestination(
                snapshot.bindingGraph,
                snapshot.visibilityIndex,
                featureCanonical,
                scenarioMeta
                    ? { scenarioName: scenarioMeta.name, scenarioOrdinal: scenarioMeta.ordinal }
                    : undefined
            );
            const targetDestination =
                destination.status === 'resolved'
                    ? {
                          targetModuleUri: destination.target.canonicalUri,
                          targetModuleRelativePath: destination.target.relativePath
                      }
                    : bindings[0]
                      ? {
                            targetModuleUri: bindings[0].moduleCanonicalUri,
                            targetModuleRelativePath: bindings[0].moduleRelativePath
                        }
                      : undefined;

            const isBackground = scenarioNode === undefined;

            for (let idx = 0; idx < rawSteps.length; idx++) {
                if (isStale?.()) {
                    return;
                }
                const step = rawSteps[idx];
                const eff = effSteps[idx];
                const stepText = step.text.trim();
                const keyword = step.keyword.trim();

                const line0 = Math.max(0, step.location.line - 1);
                if (line0 >= document.lineCount) {
                    continue;
                }
                const lineText = document.lineAt(line0).text;
                const range = resolveLineTokenRange(lineText, line0, stepText, step.location.column);

                // Build per-consumer evaluation entries so shared Backgrounds evaluate each
                // consuming scenario's interpolated texts strictly within that consumer's scopes.
                const evalEntries: Array<{
                    readonly targetScopes: readonly PytestBddModuleVisibilityScope[];
                    readonly candidates: readonly {
                        readonly text: string;
                        readonly rowLine?: number;
                        readonly hasMissingPlaceholder: boolean;
                    }[];
                }> =
                    isBackground && backgroundConsumers && backgroundConsumers.length > 0
                        ? backgroundConsumers.map(consumer => ({
                              targetScopes: consumer.scopes,
                              candidates: buildStepEvaluationCandidates(
                                  stepText,
                                  true,
                                  consumer.outlineRows,
                                  consumer.isOutline
                              )
                          }))
                        : [
                              {
                                  targetScopes: scopes,
                                  candidates: buildStepEvaluationCandidates(
                                      stepText,
                                      isBackground,
                                      outlineRows,
                                      Boolean(scenarioNode?.examples && scenarioNode.examples.length > 0)
                                  )
                              }
                          ];
                const totalCandidateCount = evalEntries.reduce((acc, e) => acc + e.candidates.length, 0);

                let resolvedCount = 0;
                let ambiguousCount = 0;
                let uncertainCount = 0;
                let undefinedCount = 0;
                let missingPlaceholderCount = 0;
                let firstAmbiguousRes: PytestBddScopedStepResolution | undefined;
                let firstUncertainRes: PytestBddScopedStepResolution | undefined;
                let firstInvalidConverterMsg: string | undefined;
                let firstUndefinedSample: {
                    text: string;
                    rowLine?: number;
                    targetScopes?: readonly PytestBddModuleVisibilityScope[];
                } | undefined;
                let firstMissingPlaceholderRowLine: number | undefined;

                for (const entry of evalEntries) {
                    for (const candidate of entry.candidates) {
                        if (candidate.hasMissingPlaceholder) {
                            missingPlaceholderCount++;
                            if (firstMissingPlaceholderRowLine === undefined) {
                                firstMissingPlaceholderRowLine = candidate.rowLine;
                            }
                            if (!firstUndefinedSample) {
                                firstUndefinedSample = { ...candidate, targetScopes: entry.targetScopes };
                            }
                            continue;
                        }

                        // Evaluate strictly within this consumer's bound module scopes
                        const scopeResList = entry.targetScopes.map(sc =>
                            resolveStepInScope(sc, eff.effectiveKeyword, candidate.text)
                        );
                        const anyAmbiguous = scopeResList.find(r => r.status === 'ambiguous');
                        const anyUncertain = scopeResList.find(r => r.status === 'uncertain');
                        const anyUndefined = scopeResList.find(r => r.status === 'undefined');

                        if (anyAmbiguous) {
                            ambiguousCount++;
                            if (!firstAmbiguousRes) {
                                firstAmbiguousRes = anyAmbiguous;
                            }
                        } else if (anyUncertain) {
                            uncertainCount++;
                            if (!firstUncertainRes) {
                                firstUncertainRes = anyUncertain;
                            }
                        } else if (anyUndefined) {
                            undefinedCount++;
                            if (!firstUndefinedSample) {
                                firstUndefinedSample = { ...candidate, targetScopes: entry.targetScopes };
                            }
                        } else {
                            resolvedCount++;
                            for (const sr of scopeResList) {
                                const badConv = sr.winner?.converterChecks.find(c => c.status === 'invalid_value');
                                if (badConv && !firstInvalidConverterMsg) {
                                    firstInvalidConverterMsg = badConv.message;
                                }
                            }
                        }
                    }
                }

                if (ambiguousCount > 0 && firstAmbiguousRes) {
                    const patterns = firstAmbiguousRes.matches
                        .map(m => `'${m.definition.compiled.decorator.pattern}'`)
                        .join(', ');
                    const diag = new RuleDiagnostic(
                        range,
                        `⚠️ Ambiguous pytest-bdd step: matches multiple definitions at the same visibility tier (${patterns})`,
                        vscode.DiagnosticSeverity.Warning,
                        'ambiguous-step',
                        document.version
                    );
                    diag.source = 'Gherkin Definition';
                    diagnostics.push(diag);
                }

                if (undefinedCount > 0 || missingPlaceholderCount > 0) {
                    // Check if step exists under a different keyword in scope to offer keyword-change Quick Fix
                    const otherKeywords: Array<'given' | 'when' | 'then'> = (
                        ['given', 'when', 'then'] as const
                    ).filter(k => k !== eff.effectiveKeyword);
                    const matchingOtherTypes: Array<'given' | 'when' | 'then'> = [];
                    const sampleText = firstUndefinedSample?.text ?? stepText;
                    const sampleScopes = firstUndefinedSample?.targetScopes ?? scopes;
                    if (missingPlaceholderCount === 0) {
                        for (const okw of otherKeywords) {
                            const matchedOther = sampleScopes.some(sc => {
                                const r = resolveStepInScope(sc, okw, sampleText);
                                return r.status === 'resolved' || r.status === 'ambiguous';
                            });
                            if (matchedOther) {
                                matchingOtherTypes.push(okw);
                            }
                        }
                    }

                    const definedAs = matchingOtherTypes.map(t => `@${t}`).join(', ');
                    const rowSuffix =
                        missingPlaceholderCount > 0 && firstMissingPlaceholderRowLine !== undefined
                            ? ` (missing Examples column placeholder for row at line ${firstMissingPlaceholderRowLine})`
                            : undefinedCount > 0 && firstUndefinedSample?.rowLine !== undefined && totalCandidateCount > 1
                              ? ` (e.g. Examples row at line ${firstUndefinedSample.rowLine})`
                              : '';
                    const msg =
                        matchingOtherTypes.length > 0
                            ? `⚠️ Undefined pytest-bdd '${keyword}' step (defined as ${definedAs}): "${stepText}"`
                            : `⚠️ Undefined pytest-bdd step: "${stepText}"${rowSuffix}`;
                    const diag = new RuleDiagnostic(
                        range,
                        msg,
                        vscode.DiagnosticSeverity.Warning,
                        'undefined-step',
                        document.version,
                        {
                            framework: 'pytest-bdd',
                            stepText,
                            stepKeyword: keyword,
                            effectiveKeyword: eff.effectiveKeyword,
                            ...(targetDestination ?? {}),
                            ...(matchingOtherTypes.length > 0 ? { suggestedStepTypes: matchingOtherTypes } : {})
                        }
                    );
                    diag.source = 'Gherkin Definition';
                    diagnostics.push(diag);
                } else if (ambiguousCount === 0 && uncertainCount > 0 && firstUncertainRes) {
                    const summaryReason =
                        firstUncertainRes.reasons[0] ||
                        'Step could not be verified statically due to custom parser, dynamic expression, or external pytest plugins.';
                    const diag = new RuleDiagnostic(
                        range,
                        `ℹ️ pytest-bdd step match uncertain for "${stepText}": ${summaryReason}`,
                        vscode.DiagnosticSeverity.Information,
                        'unsupported-step-matcher',
                        document.version
                    );
                    diag.source = 'Gherkin Definition';
                    if (firstUncertainRes.uncertainDefinitions.length > 0) {
                        const related: vscode.DiagnosticRelatedInformation[] = [];
                        for (const uDef of firstUncertainRes.uncertainDefinitions.slice(0, 5)) {
                            const dec = uDef.compiled.decorator;
                            const modUri =
                                snapshot.moduleUriByCanonicalUri.get(uDef.sourceModuleCanonicalUri) ??
                                vscode.Uri.parse(uDef.sourceModuleCanonicalUri);
                            const loc = new vscode.Location(modUri, spanToVsCodeRange(dec.decoratorRange));
                            const detail =
                                uDef.compiled.error ??
                                `Non-statically-evaluable pytest-bdd step definition '${dec.pattern}'`;
                            related.push(new vscode.DiagnosticRelatedInformation(loc, detail));
                        }
                        if (related.length > 0) {
                            diag.relatedInformation = related;
                        }
                    }
                    diagnostics.push(diag);
                } else if (ambiguousCount === 0 && resolvedCount > 0 && firstInvalidConverterMsg) {
                    const diag = new RuleDiagnostic(
                        range,
                        `⚠️ pytest-bdd converter warning: ${firstInvalidConverterMsg}`,
                        vscode.DiagnosticSeverity.Warning,
                        'pytest-bdd-invalid-converter-value',
                        document.version
                    );
                    diag.source = 'Gherkin Definition';
                    diagnostics.push(diag);
                }
            }
        };

        const featureScopes = featureState.boundModuleUris.map(getScope);
        const scenarioOrdByScope = new Map<string, number>();
        const ruleOrdByName = new Map<string, number>();
        const featureBackgrounds: any[] = [];
        const featureConsumers: PytestBddBackgroundConsumerContext[] = [];

        const visitScenario = (
            sc: any,
            ruleName: string | undefined,
            ruleOrd: number
        ): {
            readonly bindings: readonly PytestBddResolvedScenarioBinding[];
            readonly consumer?: PytestBddBackgroundConsumerContext;
        } => {
            const name = String(sc.name ?? '').trim();
            const ordKey = JSON.stringify([ruleName ?? '', ruleOrd, name]);
            const ord = scenarioOrdByScope.get(ordKey) ?? 0;
            scenarioOrdByScope.set(ordKey, ord + 1);

            const scBindings = getScenarioBindings(
                snapshot.bindingGraph,
                featureCanonical,
                name,
                ord,
                undefined,
                ruleName !== undefined ? { ruleName, ruleOrdinal: ruleOrd } : undefined
            );
            if (scBindings.length === 0) {
                const scLine0 = Math.max(0, (sc.location?.line ?? 1) - 1);
                if (scLine0 < document.lineCount) {
                    const scMsg = snapshot.bindingGraph.hasDynamicBindings
                        ? `ℹ️ pytest-bdd scenario '${name}' has no static binding, but dynamic binding declarations exist in this project.`
                        : `ℹ️ pytest-bdd scenario '${name}' is not bound by any @scenario(...) decorator or scenarios(...) call.`;
                    const diag = new RuleDiagnostic(
                        document.lineAt(scLine0).range,
                        scMsg,
                        vscode.DiagnosticSeverity.Information,
                        'pytest-bdd-unbound-scenario',
                        document.version
                    );
                    diag.source = 'Gherkin Definition';
                    diagnostics.push(diag);
                }
                return { bindings: [] };
            }

            const scScopes = Array.from(new Set(scBindings.map(b => b.moduleCanonicalUri))).map(getScope);
            evaluateStepsInScopes(sc.steps ?? [], scScopes, scBindings, sc, { name, ordinal: ord });
            const extracted = extractScenarioOutlineRows(sc, MAX_OUTLINE_ROWS_PER_STEP);
            const consumer: PytestBddBackgroundConsumerContext = {
                scopes: Object.freeze(scScopes),
                bindings: Object.freeze(scBindings),
                isOutline: Boolean(sc.examples && sc.examples.length > 0),
                outlineRows: Object.freeze(extracted.rows)
            };
            featureConsumers.push(consumer);
            return { bindings: scBindings, consumer };
        };

        for (const child of gherkinDocument.feature.children ?? []) {
            if (isStale?.()) {
                return;
            }
            if (child.background) {
                featureBackgrounds.push(child.background);
            } else if (child.scenario) {
                visitScenario(child.scenario, undefined, 0);
            } else if (child.rule) {
                const rName = String(child.rule.name ?? '').trim();
                const rOrd = ruleOrdByName.get(rName) ?? 0;
                ruleOrdByName.set(rName, rOrd + 1);
                const ruleBackgrounds: any[] = [];
                const ruleBindings: PytestBddResolvedScenarioBinding[] = [];
                const ruleConsumers: PytestBddBackgroundConsumerContext[] = [];
                const seenRuleBindingKeys = new Set<string>();
                for (const rc of child.rule.children ?? []) {
                    if (isStale?.()) {
                        return;
                    }
                    if (rc.background) {
                        ruleBackgrounds.push(rc.background);
                    } else if (rc.scenario) {
                        const visited = visitScenario(rc.scenario, rName || undefined, rOrd);
                        if (visited.consumer) {
                            ruleConsumers.push(visited.consumer);
                        }
                        for (const b of visited.bindings) {
                            const bKey = `${b.moduleCanonicalUri}:${b.navigationRange.startLine}:${b.navigationRange.startCol}`;
                            if (!seenRuleBindingKeys.has(bKey)) {
                                seenRuleBindingKeys.add(bKey);
                                ruleBindings.push(b);
                            }
                        }
                    }
                }
                if (ruleBackgrounds.length > 0 && ruleBindings.length > 0) {
                    const ruleScopes = Array.from(new Set(ruleBindings.map(b => b.moduleCanonicalUri))).map(getScope);
                    for (const bg of ruleBackgrounds) {
                        if (isStale?.()) {
                            return;
                        }
                        evaluateStepsInScopes(
                            bg.steps ?? [],
                            ruleScopes,
                            ruleBindings,
                            undefined,
                            undefined,
                            ruleConsumers
                        );
                    }
                }
            }
        }

        for (const bg of featureBackgrounds) {
            if (isStale?.()) {
                return;
            }
            evaluateStepsInScopes(
                bg.steps ?? [],
                featureScopes,
                featureState.bindings,
                undefined,
                undefined,
                featureConsumers
            );
        }
    }

    /**
     * Checks whether a `TextDocument` or `Uri` can be matched with a quick-fix
     * target module URI from its cached snapshot.
     */
    public resolveModuleUriFromCanonical(
        canonicalUri: string
    ): vscode.Uri | undefined {
        const normalized = canonicalizeResourceUri(canonicalUri);
        for (const snap of this.snapshotsByRoot.values()) {
            const found =
                snap.moduleUriByCanonicalUri.get(canonicalUri) ??
                snap.moduleUriByCanonicalUri.get(normalized);
            if (found) {
                return found;
            }
        }
        try {
            return vscode.Uri.parse(canonicalUri);
        } catch {
            return undefined;
        }
    }

    /**
     * Resolves cached/open Python source for `canonicalUri` from active open buffers
     * first, then cached project snapshots.
     */
    public getModuleSourceForCanonical(canonicalUri: string): string | undefined {
        const targetUri = this.resolveModuleUriFromCanonical(canonicalUri);
        if (targetUri) {
            const openDoc = vscode.workspace.textDocuments.find(
                d => !d.isClosed && d.uri.toString() === targetUri.toString()
            );
            if (openDoc) {
                return openDoc.getText();
            }
        }
        const normalized = canonicalizeResourceUri(canonicalUri);
        for (const snap of this.snapshotsByRoot.values()) {
            const found =
                snap.moduleSourcesByCanonicalUri.get(canonicalUri) ??
                snap.moduleSourcesByCanonicalUri.get(normalized);
            if (found !== undefined) {
                return found;
            }
        }
        return undefined;
    }

    /**
     * Resolves a binding-aware destination and plans style-preserving, import-merging
     * `pytest-bdd` step generation edits as a `vscode.WorkspaceEdit`.
     */
    public buildStepGenerationWorkspaceEdit(options: {
        readonly steps: readonly PytestBddStepGenerationRequest[];
        readonly targetModuleCanonicalUri: string;
        readonly targetModuleRelativePath?: string;
        readonly needsConfirmation?: boolean;
    }): {
        readonly edit: vscode.WorkspaceEdit;
        readonly plan: PytestBddStepGenerationPlan;
    } | undefined {
        if (!isWorkspaceTrusted()) {
            return undefined;
        }
        const targetUri = this.resolveModuleUriFromCanonical(options.targetModuleCanonicalUri);
        if (!targetUri) {
            return undefined;
        }

        // Prefer live open buffers and async-populated snapshot sources so
        // provideCodeActions never blocks the Extension Host with sync disk I/O.
        const targetSource = this.getModuleSourceForCanonical(options.targetModuleCanonicalUri) ?? '';

        const normalizedTarget = canonicalizeResourceUri(options.targetModuleCanonicalUri);
        let existingScope: PytestBddModuleVisibilityScope | undefined;
        for (const snap of this.snapshotsByRoot.values()) {
            if (
                snap.visibilityIndex.modulesByUri[options.targetModuleCanonicalUri] ||
                snap.visibilityIndex.modulesByUri[normalizedTarget]
            ) {
                existingScope = resolveModuleVisibilityScope(
                    snap.visibilityIndex,
                    options.targetModuleCanonicalUri
                );
                break;
            }
        }

        const plan = planPytestBddStepGeneration({
            steps: options.steps,
            targetModuleCanonicalUri: options.targetModuleCanonicalUri,
            targetModuleRelativePath: options.targetModuleRelativePath,
            targetModuleSource: targetSource,
            existingScope,
            needsConfirmation: options.needsConfirmation ?? false
        });

        if (!plan.ok || plan.edits.length === 0) {
            return undefined;
        }

        const edit = new vscode.WorkspaceEdit();
        for (const planned of plan.edits) {
            const metadata: vscode.WorkspaceEditEntryMetadata = {
                needsConfirmation: planned.needsConfirmation,
                label: planned.label
            };
            edit.replace(targetUri, spanToVsCodeRange(planned.range), planned.newText, metadata);
        }

        return { edit, plan };
    }

    // -----------------------------------------------------------------------
    // 6. Safe Step Rename Routing (both `.feature` and `.py`)
    // -----------------------------------------------------------------------

    private async buildRenameWorkspaceContext(
        document: vscode.TextDocument,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        token?: vscode.CancellationToken
    ) {
        const canonical = ResourceIdentity.getCanonicalUriString(document.uri);
        const normCanonical = canonicalizeResourceUri(canonical);
        const featureSources = new Map(snapshot.featureSourcesByCanonicalUri);
        const featureAsts = new Map(snapshot.featureAstByCanonicalUri);
        const moduleSources = new Map(snapshot.moduleSourcesByCanonicalUri);

        // Overlay all open dirty documents in this project so step-only edits never use stale AST/text
        for (const openDoc of vscode.workspace.textDocuments) {
            if (openDoc.isClosed || typeof openDoc.getText !== 'function') {
                continue;
            }
            const openCanon = ResourceIdentity.getCanonicalUriString(openDoc.uri);
            const openNorm = canonicalizeResourceUri(openCanon);
            if (isPythonResourceUri(openDoc.uri) || openDoc.languageId === 'python') {
                if (moduleSources.has(openCanon) || moduleSources.has(openNorm)) {
                    const liveText = openDoc.getText();
                    moduleSources.set(openCanon, liveText);
                    moduleSources.set(openNorm, liveText);
                }
            } else if (openDoc.languageId === 'feature' || openDoc.languageId === 'gherkin') {
                if (featureSources.has(openCanon) || featureSources.has(openNorm)) {
                    const liveText = openDoc.getText();
                    const prevText = featureSources.get(openCanon) ?? featureSources.get(openNorm);
                    if (liveText !== prevText) {
                        featureSources.set(openCanon, liveText);
                        featureSources.set(openNorm, liveText);
                        try {
                            const parsed = await astRepository.getAST(openDoc);
                            if (parsed.document) {
                                featureAsts.set(openCanon, parsed.document);
                                featureAsts.set(openNorm, parsed.document);
                            }
                        } catch {
                            // Keep snapshot AST if unsaved buffer cannot parse
                        }
                    }
                }
            }
        }

        if (typeof document.getText === 'function') {
            const liveText = document.getText();
            if (isPythonResourceUri(document.uri) || document.languageId === 'python') {
                moduleSources.set(canonical, liveText);
                moduleSources.set(normCanonical, liveText);
            } else {
                const prevText = featureSources.get(canonical) ?? featureSources.get(normCanonical);
                featureSources.set(canonical, liveText);
                featureSources.set(normCanonical, liveText);
                if (liveText !== prevText || !featureAsts.has(canonical)) {
                    try {
                        const parsed = await astRepository.getAST(document);
                        if (parsed.document) {
                            featureAsts.set(canonical, parsed.document);
                            featureAsts.set(normCanonical, parsed.document);
                        }
                    } catch {
                        // Keep snapshot AST if unsaved buffer cannot parse
                    }
                }
            }
        }

        return {
            bindingGraph: snapshot.bindingGraph,
            visibilityIndex: snapshot.visibilityIndex,
            featureAstByCanonicalUri: featureAsts,
            featureSourcesByCanonicalUri: featureSources,
            moduleSourcesByCanonicalUri: moduleSources,
            isCancelled: () => Boolean(token?.isCancellationRequested)
        };
    }

    public async prepareRename(
        document: vscode.TextDocument,
        position: vscode.Position,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        token?: vscode.CancellationToken
    ): Promise<{ range: vscode.Range; placeholder: string } | undefined> {
        if (token?.isCancellationRequested || document.isClosed) {
            return undefined;
        }
        if (!isWorkspaceTrusted()) {
            throw new WorkspaceTrustRequiredError(
                'refactoring',
                'Renaming steps modifies Python code and requires Workspace Trust.'
            );
        }
        const canonical = ResourceIdentity.getCanonicalUriString(document.uri);
        const isPython = isPythonResourceUri(document.uri) || document.languageId === 'python';
        const ctx = await this.buildRenameWorkspaceContext(document, snapshot, token);
        if (token?.isCancellationRequested || document.isClosed) {
            return undefined;
        }
        const prepared = preparePytestBddStepRename(
            ctx,
            canonical,
            isPython ? 'python' : 'feature',
            position.line,
            position.character
        );
        if (!prepared.ok) {
            if (prepared.code === 'cancelled') {
                return undefined;
            }
            throw new Error(prepared.message);
        }
        return {
            range: spanToVsCodeRange(prepared.range),
            placeholder: prepared.placeholder
        };
    }

    public async provideRenameEdits(
        document: vscode.TextDocument,
        position: vscode.Position,
        newName: string,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        token?: vscode.CancellationToken,
        options?: { readonly requirePreviewConfirmation?: boolean }
    ): Promise<vscode.WorkspaceEdit | undefined> {
        if (token?.isCancellationRequested || document.isClosed || !vscode.workspace.isTrusted) {
            return undefined;
        }
        const initialVersion = document.version;
        const canonical = ResourceIdentity.getCanonicalUriString(document.uri);
        const isPython = isPythonResourceUri(document.uri) || document.languageId === 'python';
        const ctx = await this.buildRenameWorkspaceContext(document, snapshot, token);
        if (token?.isCancellationRequested || document.isClosed || document.version !== initialVersion) {
            return undefined;
        }
        const plan = planPytestBddStepRename(
            ctx,
            canonical,
            isPython ? 'python' : 'feature',
            position.line,
            position.character,
            newName,
            options
        );

        if (
            token?.isCancellationRequested ||
            document.isClosed ||
            (initialVersion !== undefined && document.version !== initialVersion)
        ) {
            return undefined;
        }

        if (!plan.ok) {
            if (plan.code !== 'cancelled') {
                vscode.window.showWarningMessage(plan.message);
            }
            return undefined;
        }

        if (plan.noOp || plan.edits.length === 0) {
            return undefined;
        }

        const edit = new vscode.WorkspaceEdit();
        for (const planned of plan.edits) {
            const targetUri = this.resolveTargetUriFromSnapshot(planned, snapshot, document.uri);
            const metadata: vscode.WorkspaceEditEntryMetadata = {
                needsConfirmation: planned.needsConfirmation,
                label: planned.label
            };
            edit.replace(targetUri, spanToVsCodeRange(planned.range), planned.newText, metadata);
        }

        return edit;
    }

    private resolveTargetUriFromSnapshot(
        planned: PytestBddPlannedTextEdit,
        snapshot: PytestBddProjectIntelligenceSnapshot,
        fallbackUri: vscode.Uri
    ): vscode.Uri {
        const raw = planned.fileCanonicalUri;
        const norm = canonicalizeResourceUri(raw);
        return (
            snapshot.moduleUriByCanonicalUri.get(raw) ??
            snapshot.moduleUriByCanonicalUri.get(norm) ??
            snapshot.featureUriByCanonicalUri.get(raw) ??
            snapshot.featureUriByCanonicalUri.get(norm) ??
            (canonicalizeResourceUri(ResourceIdentity.getCanonicalUriString(fallbackUri)) === norm
                ? fallbackUri
                : vscode.Uri.parse(raw))
        );
    }

    /**
     * Helper to verify `matchPytestBddStep` parity directly for diagnostics/tests.
     */
    public static matchCompiledDefinition = matchPytestBddStep;
    public static resolveGenerationDestination = resolvePytestBddGenerationDestination;
}
