import * as path from 'path';
import { canonicalizeResourceUri } from '../utils/uriCanonicalizer';
import {
    PytestBddBindingGraph,
    PytestBddResolvedScenarioBinding,
    getFeatureBindingState,
    getScenarioBindings
} from './pytestBddBindings';
import type {
    PytestBddCollectedItem,
    PytestBddCollectionReport
} from './pytestBddCollection';
import {
    PytestBddIndexingMetrics,
    PytestBddScenarioRowIndex,
    buildPytestBddScenarioRowIndex,
    resolvePytestBddRowItems
} from './pytestBddSelection';

/**
 * Pure framework-aware Test Explorer metadata & state classifier.
 *
 * Keeps Behave TestItems completely untouched while giving `pytest-bdd` and
 * ambiguous-ownership nodes explicit framework identity, static binding info,
 * trusted collection state (`collected` vs `static_uncollected` vs `unbound`
 * vs `collection_error`), exact pytest `nodeid` mappings, and capability-gated
 * runnability decisions—without ever importing `vscode` or fabricating ordinary
 * pytest items owned by the Python extension.
 */

export type TestItemFrameworkKind = 'behave' | 'pytest-bdd' | 'ambiguous';

export type PytestBddTreeItemState =
    | 'collected'
    | 'static_uncollected'
    | 'unbound'
    | 'collection_error';

export interface PytestBddBindingLocation {
    readonly moduleCanonicalUri: string;
    readonly moduleRelativePath: string;
    /** Verified 1-based line inside `moduleCanonicalUri`, omitted when only the module is known. */
    readonly line?: number;
    /** True when the user test module is known, but no specific binding line could be verified. */
    readonly lineUnavailable?: boolean;
    readonly symbolName?: string;
    readonly source: 'static' | 'collected';
    readonly kind:
        | 'scenario_decorator'
        | 'scenarios_bulk'
        | 'user_function'
        | 'scenarios_call'
        | 'module_only';
}

export interface TestItemFrameworkMetadata {
    readonly frameworkId: TestItemFrameworkKind;
    readonly projectRootCanonicalUri?: string;
    readonly state?: PytestBddTreeItemState;
    /** True ONLY when the item can be safely executed (Behave, or pytest-bdd with exact collected nodeids). */
    readonly runnable: boolean;
    /** Human-readable reason when `runnable` is `false`. */
    readonly nonRunnableReason?: string;
    /** Relative paths of Python test modules binding this feature/scenario (static first, then verified collected). */
    readonly bindingModuleRelativePaths: readonly string[];
    /** Canonical URIs of Python test modules binding this feature/scenario (static first, then verified collected). */
    readonly bindingModuleCanonicalUris: readonly string[];
    /** Python test function symbol name(s) binding this scenario, when known. */
    readonly bindingSymbolNames: readonly string[];
    /** Verified user binding locations (static bindings preferred; collected user module fallback never includes internal wrappers). */
    readonly bindingLocations?: readonly PytestBddBindingLocation[];
    /** Exact pytest `nodeid`s mapped from trusted collection (empty until collected). */
    readonly collectedNodeIds: readonly string[];
    /** Optional custom pytest `callspec.id`s mapped for this item. */
    readonly customParameterIds: readonly string[];
    /** Optional `collectionId` from the trusted collection pass that produced `collectedNodeIds`. */
    readonly collectionId?: string;
    /** Optional cross-run `logicalCaseId` when mapped to a single logical case. */
    readonly logicalCaseId?: string;
    /** True when the project has dynamic `@scenario`/`scenarios()` calls that require trusted collection. */
    readonly dynamicBindingPossible: boolean;
    /** True when one or more matched collected items had unresolved dynamic metadata. */
    readonly hasUnresolvedDynamicMetadata: boolean;
    /** True when workspace edits invalidated the cached collection for this root. */
    readonly stale?: boolean;
    /** Distinct Python binding count matched for this item (when collected). */
    readonly bindingCount?: number;
    /** Parametrized fixture invocation multiplier per Gherkin row (when > 1). */
    readonly fixtureMultiplicationFactor?: number;
    /** Explicit remediation when `frameworkId === 'ambiguous'`. */
    readonly ambiguityRemediation?: string;
}

export interface PytestBddFeatureTreeSummary {
    readonly metadata: TestItemFrameworkMetadata;
    readonly fileDescription: string;
    readonly featureDescription: string;
    readonly errorMessage?: string;
}

export interface PytestBddScenarioTreeClassification {
    readonly metadata: TestItemFrameworkMetadata;
    readonly description: string;
}

export function createBehaveItemMetadata(
    projectRootCanonicalUri?: string
): TestItemFrameworkMetadata {
    return Object.freeze({
        frameworkId: 'behave',
        ...(projectRootCanonicalUri ? { projectRootCanonicalUri } : {}),
        runnable: true,
        bindingModuleRelativePaths: Object.freeze([]),
        bindingModuleCanonicalUris: Object.freeze([]),
        bindingSymbolNames: Object.freeze([]),
        collectedNodeIds: Object.freeze([]),
        customParameterIds: Object.freeze([]),
        dynamicBindingPossible: false,
        hasUnresolvedDynamicMetadata: false
    });
}

export function createAmbiguousItemMetadata(
    candidateFrameworkIds: readonly string[],
    remediation: string,
    projectRootCanonicalUri?: string
): TestItemFrameworkMetadata {
    const label = candidateFrameworkIds.length > 0 ? candidateFrameworkIds.join(' vs ') : 'behave vs pytest-bdd';
    return Object.freeze({
        frameworkId: 'ambiguous',
        ...(projectRootCanonicalUri ? { projectRootCanonicalUri } : {}),
        runnable: false,
        nonRunnableReason: `Cannot run tests while BDD framework ownership is ambiguous (${label}). ${remediation}`,
        bindingModuleRelativePaths: Object.freeze([]),
        bindingModuleCanonicalUris: Object.freeze([]),
        bindingSymbolNames: Object.freeze([]),
        collectedNodeIds: Object.freeze([]),
        customParameterIds: Object.freeze([]),
        dynamicBindingPossible: false,
        hasUnresolvedDynamicMetadata: false,
        ambiguityRemediation: remediation
    });
}

export interface PytestBddCollectionScenarioIndexEntry {
    readonly items: readonly PytestBddCollectedItem[];
    readonly rowIndex: PytestBddScenarioRowIndex;
    readonly unrepresentableItem?: PytestBddCollectedItem;
    readonly hasUnresolvedDynamicMetadata: boolean;
}

export interface PytestBddCollectionLineIndex {
    readonly items: readonly PytestBddCollectedItem[];
    readonly outlineItems: readonly PytestBddCollectedItem[];
    readonly byNormalizedScenarioName: ReadonlyMap<string, PytestBddCollectionScenarioIndexEntry>;
}

export interface PytestBddCollectionFeatureIndex {
    readonly items: readonly PytestBddCollectedItem[];
    readonly byScenarioLine: ReadonlyMap<number, PytestBddCollectionLineIndex>;
}

export interface PytestBddCollectionReportIndex {
    readonly report: PytestBddCollectionReport;
    readonly collectionId?: string;
    readonly projectRootCanonicalUri: string;
    readonly byFeatureCanonicalUri: ReadonlyMap<string, PytestBddCollectionFeatureIndex>;
    readonly rawToCanonicalFeatureUri: ReadonlyMap<string, string>;
}

const collectionReportIndexCache = new WeakMap<PytestBddCollectionReport, PytestBddCollectionReportIndex>();

/**
 * Builds an immutable per-collection index in a single O(N) pass over `report.items`,
 * indexing by canonical feature URI, 1-based scenario line, normalized scenario name,
 * and precomputed per-binding/value/occurrence outline row lookups.
 * Returns `undefined` if cancelled via `options.token`.
 */
export function createPytestBddCollectionReportIndex(
    report: PytestBddCollectionReport,
    options?: {
        readonly token?: { readonly isCancellationRequested: boolean };
        readonly metrics?: PytestBddIndexingMetrics;
    }
): PytestBddCollectionReportIndex | undefined {
    const token = options?.token;
    const metrics = options?.metrics;
    if (token?.isCancellationRequested) {
        return undefined;
    }
    if (metrics) {
        metrics.indexBuilds++;
    }

    const rawToCanonicalFeatureUri = new Map<string, string>();
    const canonicalizeCached = (raw: string): string => {
        const cached = rawToCanonicalFeatureUri.get(raw);
        if (cached !== undefined) {
            return cached;
        }
        if (metrics) {
            metrics.uriCanonicalizations++;
        }
        const canonical = canonicalizeResourceUri(raw);
        rawToCanonicalFeatureUri.set(raw, canonical);
        if (canonical !== raw) {
            rawToCanonicalFeatureUri.set(canonical, canonical);
        }
        return canonical;
    };

    interface MutableLineBucket {
        items: PytestBddCollectedItem[];
        outlineItems: PytestBddCollectedItem[];
        byName: Map<string, PytestBddCollectedItem[]>;
    }
    interface MutableFeatureBucket {
        items: PytestBddCollectedItem[];
        byLine: Map<number, MutableLineBucket>;
    }

    const featureBuckets = new Map<string, MutableFeatureBucket>();
    const items = report.items;
    for (let i = 0; i < items.length; i++) {
        if ((i & 255) === 0 && token?.isCancellationRequested) {
            return undefined;
        }
        if (metrics) {
            metrics.reportItemScans++;
        }
        const item = items[i];
        if (!item.featureCanonicalUri) {
            continue;
        }
        const featCanon = canonicalizeCached(item.featureCanonicalUri);
        let featBucket = featureBuckets.get(featCanon);
        if (!featBucket) {
            featBucket = { items: [], byLine: new Map() };
            featureBuckets.set(featCanon, featBucket);
        }
        featBucket.items.push(item);

        if (typeof item.scenarioLine === 'number') {
            let lineBucket = featBucket.byLine.get(item.scenarioLine);
            if (!lineBucket) {
                lineBucket = { items: [], outlineItems: [], byName: new Map() };
                featBucket.byLine.set(item.scenarioLine, lineBucket);
            }
            lineBucket.items.push(item);
            if (item.isOutline) {
                lineBucket.outlineItems.push(item);
            }
            const normalizedName = normalizeScenarioNameForIdentity(item.scenarioName);
            let nameList = lineBucket.byName.get(normalizedName);
            if (!nameList) {
                nameList = [];
                lineBucket.byName.set(normalizedName, nameList);
            }
            nameList.push(item);
        }
    }

    if (token?.isCancellationRequested) {
        return undefined;
    }

    const byFeatureCanonicalUri = new Map<string, PytestBddCollectionFeatureIndex>();
    for (const [featCanon, featBucket] of featureBuckets.entries()) {
        if (token?.isCancellationRequested) {
            return undefined;
        }
        const byScenarioLine = new Map<number, PytestBddCollectionLineIndex>();
        for (const [lineNo, lineBucket] of featBucket.byLine.entries()) {
            const byNormalizedScenarioName = new Map<string, PytestBddCollectionScenarioIndexEntry>();
            for (const [normName, nameItems] of lineBucket.byName.entries()) {
                const frozenItems = Object.freeze(nameItems);
                const rowIndex = buildPytestBddScenarioRowIndex(frozenItems, { metrics });
                let unrepresentableItem: PytestBddCollectedItem | undefined;
                let hasUnresolvedDynamicMetadata = false;
                for (let j = 0; j < frozenItems.length; j++) {
                    const it = frozenItems[j];
                    if (!unrepresentableItem && it.nodeidUnrepresentable) {
                        unrepresentableItem = it;
                    }
                    if (it.dynamicMetadataUnresolved) {
                        hasUnresolvedDynamicMetadata = true;
                    }
                }
                byNormalizedScenarioName.set(
                    normName,
                    Object.freeze({
                        items: frozenItems,
                        rowIndex,
                        ...(unrepresentableItem ? { unrepresentableItem } : {}),
                        hasUnresolvedDynamicMetadata
                    })
                );
            }
            byScenarioLine.set(
                lineNo,
                Object.freeze({
                    items: Object.freeze(lineBucket.items),
                    outlineItems: Object.freeze(lineBucket.outlineItems),
                    byNormalizedScenarioName
                })
            );
        }
        byFeatureCanonicalUri.set(
            featCanon,
            Object.freeze({
                items: Object.freeze(featBucket.items),
                byScenarioLine
            })
        );
    }

    if (token?.isCancellationRequested) {
        return undefined;
    }

    const index: PytestBddCollectionReportIndex = Object.freeze({
        report,
        ...(report.collectionId ? { collectionId: report.collectionId } : {}),
        projectRootCanonicalUri: report.projectRootCanonicalUri,
        byFeatureCanonicalUri,
        rawToCanonicalFeatureUri
    });
    collectionReportIndexCache.set(report, index);
    return index;
}

function getOrBuildCollectionReportIndex(
    report: PytestBddCollectionReport | undefined,
    explicitIndex?: PytestBddCollectionReportIndex,
    metrics?: PytestBddIndexingMetrics
): PytestBddCollectionReportIndex | undefined {
    if (!report) {
        return undefined;
    }
    if (explicitIndex && explicitIndex.report === report) {
        return explicitIndex;
    }
    const cached = collectionReportIndexCache.get(report);
    if (cached) {
        return cached;
    }
    return createPytestBddCollectionReportIndex(report, { metrics });
}

function resolveCanonicalFeatureUriForIndex(
    featureCanonicalUri: string,
    index: PytestBddCollectionReportIndex | undefined,
    metrics?: PytestBddIndexingMetrics
): string {
    const cached = index?.rawToCanonicalFeatureUri.get(featureCanonicalUri);
    if (cached !== undefined) {
        return cached;
    }
    if (metrics) {
        metrics.uriCanonicalizations++;
    }
    return canonicalizeResourceUri(featureCanonicalUri);
}

function normalizeScenarioNameForIdentity(name: string | undefined): string {
    return String(name ?? '').trim();
}

function matchesStaticBindingEvidence(
    item: PytestBddCollectedItem,
    staticBindings: readonly PytestBddResolvedScenarioBinding[]
): boolean {
    if (staticBindings.length === 0) {
        return false;
    }
    const itemModuleCanonical = item.moduleCanonicalUri
        ? canonicalizeResourceUri(item.moduleCanonicalUri)
        : undefined;
    const itemModuleRel = item.moduleRelPath?.replace(/\\/g, '/');
    const itemFunc = item.functionName?.trim();

    return staticBindings.some(binding => {
        const bindingModuleCanonical = canonicalizeResourceUri(binding.moduleCanonicalUri);
        const bindingModuleRel = binding.moduleRelativePath.replace(/\\/g, '/');
        const moduleMatches = Boolean(
            (itemModuleCanonical && itemModuleCanonical === bindingModuleCanonical) ||
            (itemModuleRel && itemModuleRel === bindingModuleRel)
        );
        if (!moduleMatches) {
            return false;
        }
        if (binding.bindingKind === 'scenario_decorator' && binding.functionName) {
            return Boolean(itemFunc && itemFunc === binding.functionName);
        }
        return binding.bindingKind === 'scenarios_bulk';
    });
}

function interpolateOutlineScenarioTemplate(
    templateScenarioName: string,
    exampleParams: Readonly<Record<string, string>> | undefined
): string | undefined {
    if (!exampleParams) {
        return undefined;
    }
    return templateScenarioName.replace(/<([^<>]+)>/g, (match, key: string) => {
        if (Object.prototype.hasOwnProperty.call(exampleParams, key)) {
            return String(exampleParams[key]);
        }
        return match;
    });
}

function matchesOutlineTemplateName(
    templateScenarioName: string,
    collectedItem: PytestBddCollectedItem
): boolean {
    const templateTrimmed = normalizeScenarioNameForIdentity(templateScenarioName);
    const collectedTrimmed = normalizeScenarioNameForIdentity(collectedItem.scenarioName);
    if (!templateTrimmed || !collectedTrimmed || !collectedItem.isOutline) {
        return false;
    }
    if (templateTrimmed === collectedTrimmed) {
        return true;
    }
    if (!/<[^<>]+>/.test(templateTrimmed)) {
        return false;
    }
    if (collectedItem.exampleParams && !collectedItem.exampleParamsTruncated) {
        const rendered = interpolateOutlineScenarioTemplate(templateTrimmed, collectedItem.exampleParams);
        if (rendered === collectedTrimmed) {
            return true;
        }
    }
    const parts = templateTrimmed.split(/<[^<>]+>/g);
    const placeholderCount = parts.length - 1;
    if (placeholderCount <= 0 || placeholderCount > 12) {
        return false;
    }
    // Require at least one non-whitespace literal anchor so a bare "<x>" never matches unrelated names
    if (!parts.some(p => p.trim().length > 0)) {
        return false;
    }
    let pos = 0;
    for (let i = 0; i < parts.length; i++) {
        const literal = parts[i];
        if (i === 0) {
            if (literal.length > 0 && !collectedTrimmed.startsWith(literal)) {
                return false;
            }
            pos = literal.length;
        } else if (i === parts.length - 1) {
            if (literal.length > 0) {
                if (!collectedTrimmed.endsWith(literal) || collectedTrimmed.length - literal.length < pos) {
                    return false;
                }
            }
        } else if (literal.length > 0) {
            const idx = collectedTrimmed.indexOf(literal, pos);
            if (idx === -1) {
                return false;
            }
            pos = idx + literal.length;
        }
    }
    return true;
}

function collectedItemMatchesScenarioIdentity(params: {
    readonly item: PytestBddCollectedItem;
    readonly scenarioName: string;
    readonly scenarioLine: number;
    readonly isOutline: boolean;
    readonly staticBindings: readonly PytestBddResolvedScenarioBinding[];
}): boolean {
    const { item, scenarioName, scenarioLine, isOutline, staticBindings } = params;
    if (item.scenarioLine !== scenarioLine) {
        return false;
    }
    const normalizedExpected = normalizeScenarioNameForIdentity(scenarioName);
    const normalizedCollected = normalizeScenarioNameForIdentity(item.scenarioName);
    if (!normalizedExpected || !normalizedCollected) {
        return false;
    }
    if (normalizedCollected === normalizedExpected) {
        return true;
    }
    if (!isOutline || !item.isOutline) {
        return false;
    }
    if (!matchesOutlineTemplateName(normalizedExpected, item)) {
        return false;
    }
    const exactExampleMatch = Boolean(
        item.exampleParams &&
        !item.exampleParamsTruncated &&
        interpolateOutlineScenarioTemplate(normalizedExpected, item.exampleParams) === normalizedCollected
    );
    return exactExampleMatch || matchesStaticBindingEvidence(item, staticBindings);
}

function formatBindingModulesShort(relPaths: readonly string[]): string {
    if (relPaths.length === 0) {
        return '';
    }
    const baseNames = Array.from(
        new Set(
            relPaths
                .map(p => path.posix.basename(p.replace(/\\/g, '/')))
                .filter(Boolean)
        )
    );
    if (baseNames.length === 0) {
        return '';
    }
    if (baseNames.length === 1) {
        return baseNames[0];
    }
    return `${baseNames[0]} +${baseNames.length - 1}`;
}

function resolveUserModuleDisplayPath(item: PytestBddCollectedItem): string | undefined {
    if (item.moduleRelPath) {
        const normalized = item.moduleRelPath.replace(/\\/g, '/');
        if (!normalized.split('/').some(seg => seg === '..')) {
            return normalized;
        }
    }
    if (item.modulePath) {
        return path.posix.basename(item.modulePath.replace(/\\/g, '/'));
    }
    return undefined;
}

/**
 * Resolves user-facing Python binding navigation locations.
 *
 * Prefers static AST bindings when available; when static metadata is absent
 * (e.g. dynamic `@scenario` / `scenarios()`), falls back strictly to verified
 * user module metadata from collection and never exposes internal runtime
 * wrapper paths/lines (`wrapperPath` / `wrapperLine`).
 */
export function resolvePytestBddBindingLocations(
    staticBindings: readonly PytestBddResolvedScenarioBinding[],
    collectedItems: readonly PytestBddCollectedItem[]
): readonly PytestBddBindingLocation[] {
    const locations: PytestBddBindingLocation[] = [];
    const seen = new Set<string>();

    if (staticBindings.length > 0) {
        for (const b of staticBindings) {
            const line1 = b.navigationRange.startLine + 1;
            const key = `static\0${b.moduleCanonicalUri}\0${line1}\0${b.bindingKind}\0${b.functionName ?? ''}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            locations.push(
                Object.freeze({
                    moduleCanonicalUri: b.moduleCanonicalUri,
                    moduleRelativePath: b.moduleRelativePath,
                    line: line1,
                    ...(b.functionName ? { symbolName: b.functionName } : {}),
                    source: 'static',
                    kind: b.bindingKind
                })
            );
        }
        return Object.freeze(locations);
    }

    for (const item of collectedItems) {
        const moduleCanonicalUri = item.moduleCanonicalUri;
        const moduleRelativePath = resolveUserModuleDisplayPath(item);
        if (!moduleCanonicalUri || !moduleRelativePath) {
            continue;
        }
        const hasVerifiedLine =
            typeof item.functionLine === 'number' &&
            Number.isInteger(item.functionLine) &&
            item.functionLine > 0 &&
            item.bindingLocationKind !== 'module_only';
        const kind: PytestBddBindingLocation['kind'] = hasVerifiedLine
            ? item.bindingLocationKind === 'scenarios_call'
                ? 'scenarios_call'
                : 'user_function'
            : 'module_only';
        const line = hasVerifiedLine ? item.functionLine : undefined;
        const symbolName = item.functionName || undefined;
        const key = `collected\0${moduleCanonicalUri}\0${line ?? 'none'}\0${kind}\0${symbolName ?? ''}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        locations.push(
            Object.freeze({
                moduleCanonicalUri,
                moduleRelativePath,
                ...(line !== undefined ? { line } : { lineUnavailable: true }),
                ...(symbolName ? { symbolName } : {}),
                source: 'collected',
                kind
            })
        );
    }

    return Object.freeze(locations);
}

/**
 * Classifies a `pytest-bdd` `.feature` file node from static binding evidence
 * plus any cached trusted collection report.
 */
export function classifyPytestBddFeatureForTree(options: {
    readonly fileName: string;
    readonly featureCanonicalUri: string;
    readonly projectRootCanonicalUri: string;
    readonly bindingGraph: PytestBddBindingGraph;
    readonly collectionReport?: PytestBddCollectionReport;
    readonly collectionIndex?: PytestBddCollectionReportIndex;
    readonly isCollectionStale?: boolean;
    readonly metrics?: PytestBddIndexingMetrics;
    readonly parsedScenarios?: ReadonlyArray<{
        readonly line: number;
        readonly name: string;
        readonly isOutline: boolean;
    }>;
}): PytestBddFeatureTreeSummary {
    const {
        fileName,
        featureCanonicalUri,
        projectRootCanonicalUri,
        bindingGraph,
        collectionReport,
        collectionIndex,
        isCollectionStale = false,
        metrics,
        parsedScenarios
    } = options;
    const reportIndex = getOrBuildCollectionReportIndex(collectionReport, collectionIndex, metrics);
    const normalizedFeature = resolveCanonicalFeatureUriForIndex(featureCanonicalUri, reportIndex, metrics);
    const featureState =
        getFeatureBindingState(bindingGraph, featureCanonicalUri) ??
        getFeatureBindingState(bindingGraph, normalizedFeature);

    const staticBindings: readonly PytestBddResolvedScenarioBinding[] = featureState?.bindings ?? [];
    const bindingModuleRelativePaths = Array.from(
        new Set(staticBindings.map(b => b.moduleRelativePath))
    ).sort();
    const bindingModuleCanonicalUris = Array.from(
        new Set(staticBindings.map(b => b.moduleCanonicalUri))
    ).sort();
    const bindingSymbolNames = Array.from(
        new Set(staticBindings.map(b => b.functionName).filter((n): n is string => Boolean(n)))
    ).sort();

    const collectedForFeature = reportIndex?.byFeatureCanonicalUri.get(normalizedFeature)?.items ?? [];
    const collectedNodeIds = collectedForFeature.map(i => i.nodeid);
    const customParameterIds = Array.from(
        new Set(collectedForFeature.map(i => i.callspecId).filter((id): id is string => Boolean(id)))
    );
    const hasUnresolvedDynamicMetadata = collectedForFeature.some(i => i.dynamicMetadataUnresolved);
    const dynamicBindingPossible = Boolean(
        featureState?.mayBeBoundDynamically || bindingGraph.hasDynamicBindings
    );
    const hasCollectionErrors = Boolean(
        collectionReport && collectionReport.collectionErrors.length > 0 && collectedNodeIds.length === 0
    );

    const hasContradictoryCollectedItems = Boolean(
        parsedScenarios &&
        collectedForFeature.length > 0 &&
        collectedForFeature.some(item => {
            if (typeof item.scenarioLine !== 'number') {
                return false;
            }
            const matchingParsed = parsedScenarios.find(sc => sc.line === item.scenarioLine);
            if (!matchingParsed) {
                return true;
            }
            return !collectedItemMatchesScenarioIdentity({
                item,
                scenarioName: matchingParsed.name,
                scenarioLine: matchingParsed.line,
                isOutline: matchingParsed.isOutline,
                staticBindings
            });
        })
    );

    if (hasContradictoryCollectedItems) {
        const modHint = formatBindingModulesShort(bindingModuleRelativePaths);
        const bindingLocations = resolvePytestBddBindingLocations(staticBindings, []);
        const metadata: TestItemFrameworkMetadata = Object.freeze({
            frameworkId: 'pytest-bdd',
            projectRootCanonicalUri,
            state: 'static_uncollected',
            runnable: false,
            nonRunnableReason:
                `Collected pytest-bdd metadata for "${fileName}" does not match the current scenarios in this file. Refresh or recollect pytest-bdd in a trusted workspace before running or debugging.`,
            bindingModuleRelativePaths: Object.freeze(bindingModuleRelativePaths),
            bindingModuleCanonicalUris: Object.freeze(bindingModuleCanonicalUris),
            bindingSymbolNames: Object.freeze(bindingSymbolNames),
            ...(bindingLocations.length > 0 ? { bindingLocations } : {}),
            collectedNodeIds: Object.freeze([]),
            customParameterIds: Object.freeze([]),
            ...(collectionReport?.collectionId ? { collectionId: collectionReport.collectionId } : {}),
            stale: true,
            dynamicBindingPossible,
            hasUnresolvedDynamicMetadata: false
        });
        return Object.freeze({
            metadata,
            fileDescription: modHint
                ? `${fileName} · pytest-bdd (${modHint} · stale)`
                : `${fileName} · pytest-bdd (stale · recollection required)`,
            featureDescription: 'Feature · pytest-bdd (stale · recollection required)'
        });
    }

    if (collectedNodeIds.length > 0) {
        const bindingLocations = resolvePytestBddBindingLocations(staticBindings, collectedForFeature);
        const effectiveBindingModuleRelativePaths =
            bindingModuleRelativePaths.length > 0
                ? bindingModuleRelativePaths
                : Array.from(
                      new Set(
                          bindingLocations
                              .map(l => l.moduleRelativePath)
                              .filter(Boolean)
                      )
                  ).sort();
        const effectiveBindingModuleCanonicalUris =
            bindingModuleCanonicalUris.length > 0
                ? bindingModuleCanonicalUris
                : Array.from(
                      new Set(
                          bindingLocations
                              .map(l => l.moduleCanonicalUri)
                              .filter(Boolean)
                      )
                  ).sort();
        const effectiveBindingSymbolNames =
            bindingSymbolNames.length > 0
                ? bindingSymbolNames
                : Array.from(
                      new Set(
                          bindingLocations
                              .map(l => l.symbolName)
                              .filter((n): n is string => Boolean(n))
                      )
                  ).sort();
        const modHint = formatBindingModulesShort(effectiveBindingModuleRelativePaths);
        const metadata: TestItemFrameworkMetadata = Object.freeze({
            frameworkId: 'pytest-bdd',
            projectRootCanonicalUri,
            state: 'collected',
            runnable: true,
            bindingModuleRelativePaths: Object.freeze(effectiveBindingModuleRelativePaths),
            bindingModuleCanonicalUris: Object.freeze(effectiveBindingModuleCanonicalUris),
            bindingSymbolNames: Object.freeze(effectiveBindingSymbolNames),
            bindingLocations,
            collectedNodeIds: Object.freeze(collectedNodeIds),
            customParameterIds: Object.freeze(customParameterIds),
            ...(collectionReport?.collectionId ? { collectionId: collectionReport.collectionId } : {}),
            ...(isCollectionStale ? { stale: true } : {}),
            dynamicBindingPossible,
            hasUnresolvedDynamicMetadata
        });
        const staleSuffix = isCollectionStale ? ' · stale' : '';
        return Object.freeze({
            metadata,
            fileDescription: modHint
                ? `${fileName} · pytest-bdd (${modHint}${staleSuffix})`
                : `${fileName} · pytest-bdd${isCollectionStale ? ' (stale)' : ''}`,
            featureDescription: `Feature · pytest-bdd (${collectedNodeIds.length} collected${staleSuffix})`
        });
    }

    if (hasCollectionErrors && collectionReport) {
        const firstErr = collectionReport.collectionErrors[0]?.message || 'pytest collection failed';
        const metadata: TestItemFrameworkMetadata = Object.freeze({
            frameworkId: 'pytest-bdd',
            projectRootCanonicalUri,
            state: 'collection_error',
            runnable: false,
            nonRunnableReason: `pytest-bdd collection failed (${collectionReport.collectionErrors.length} error(s)): ${firstErr}`,
            bindingModuleRelativePaths: Object.freeze(bindingModuleRelativePaths),
            bindingModuleCanonicalUris: Object.freeze(bindingModuleCanonicalUris),
            bindingSymbolNames: Object.freeze(bindingSymbolNames),
            collectedNodeIds: Object.freeze([]),
            customParameterIds: Object.freeze([]),
            ...(collectionReport.collectionId ? { collectionId: collectionReport.collectionId } : {}),
            dynamicBindingPossible,
            hasUnresolvedDynamicMetadata: false
        });
        return Object.freeze({
            metadata,
            fileDescription: `${fileName} · pytest-bdd (collection error)`,
            featureDescription: 'Feature · pytest-bdd (collection error)',
            errorMessage: metadata.nonRunnableReason
        });
    }

    if (staticBindings.length > 0) {
        const modHint = formatBindingModulesShort(bindingModuleRelativePaths);
        const bindingLocations = resolvePytestBddBindingLocations(staticBindings, []);
        const metadata: TestItemFrameworkMetadata = Object.freeze({
            frameworkId: 'pytest-bdd',
            projectRootCanonicalUri,
            state: 'static_uncollected',
            runnable: false,
            nonRunnableReason:
                'pytest-bdd feature has static Python bindings but exact pytest nodeids have not been collected yet. Refresh Testing Explorer in a trusted workspace before running.',
            bindingModuleRelativePaths: Object.freeze(bindingModuleRelativePaths),
            bindingModuleCanonicalUris: Object.freeze(bindingModuleCanonicalUris),
            bindingSymbolNames: Object.freeze(bindingSymbolNames),
            bindingLocations,
            collectedNodeIds: Object.freeze([]),
            customParameterIds: Object.freeze([]),
            dynamicBindingPossible,
            hasUnresolvedDynamicMetadata: false
        });
        return Object.freeze({
            metadata,
            fileDescription: modHint
                ? `${fileName} · pytest-bdd (uncollected · ${modHint})`
                : `${fileName} · pytest-bdd (uncollected)`,
            featureDescription: 'Feature · pytest-bdd (uncollected)'
        });
    }

    const metadata: TestItemFrameworkMetadata = Object.freeze({
        frameworkId: 'pytest-bdd',
        projectRootCanonicalUri,
        state: 'unbound',
        runnable: false,
        nonRunnableReason: dynamicBindingPossible
            ? 'This pytest-bdd feature has no static @scenario/scenarios() binding. Dynamic bindings exist; run trusted Refresh in Testing Explorer to collect runnable nodeids.'
            : 'This pytest-bdd feature is not bound by any @scenario(...) decorator or scenarios(...) call and cannot be run until bound.',
        bindingModuleRelativePaths: Object.freeze([]),
        bindingModuleCanonicalUris: Object.freeze([]),
        bindingSymbolNames: Object.freeze([]),
        collectedNodeIds: Object.freeze([]),
        customParameterIds: Object.freeze([]),
        dynamicBindingPossible,
        hasUnresolvedDynamicMetadata: false
    });
    return Object.freeze({
        metadata,
        fileDescription: dynamicBindingPossible
            ? `${fileName} · pytest-bdd (unbound · dynamic possible)`
            : `${fileName} · pytest-bdd (unbound)`,
        featureDescription: 'Feature · pytest-bdd (unbound)'
    });
}

/**
 * Classifies a `pytest-bdd` Scenario, Scenario Outline, or Examples row TestItem
 * using static bindings plus exact collected pytest `nodeid`s (matching by exact
 * `(featureCanonicalUri, scenarioLine)` first, preserving duplicate bindings,
 * duplicate Examples rows, custom parameter IDs, and parametrized fixture
 * multiplication—and refusing ambiguous mappings rather than broadening scope).
 */
export function classifyPytestBddScenarioOrExampleForTree(options: {
    readonly kind: 'scenario' | 'outline' | 'example';
    readonly featureCanonicalUri: string;
    readonly projectRootCanonicalUri: string;
    readonly scenarioName: string;
    readonly scenarioLine: number;
    readonly scenarioOrdinal: number;
    readonly bindingGraph: PytestBddBindingGraph;
    readonly collectionReport?: PytestBddCollectionReport;
    readonly collectionIndex?: PytestBddCollectionReportIndex;
    readonly isCollectionStale?: boolean;
    readonly metrics?: PytestBddIndexingMetrics;
    readonly exampleRow?: {
        readonly columns: readonly string[];
        readonly values: readonly string[];
        readonly rowIndexInOutline: number;
        readonly totalOutlineRows?: number;
        readonly duplicateOccurrenceIndex?: number;
        readonly totalDuplicateOccurrences?: number;
    };
}): PytestBddScenarioTreeClassification {
    const {
        kind,
        featureCanonicalUri,
        projectRootCanonicalUri,
        scenarioName,
        scenarioLine,
        scenarioOrdinal,
        bindingGraph,
        collectionReport,
        collectionIndex,
        isCollectionStale = false,
        metrics,
        exampleRow
    } = options;

    const reportIndex = getOrBuildCollectionReportIndex(collectionReport, collectionIndex, metrics);
    const normalizedFeature = resolveCanonicalFeatureUriForIndex(featureCanonicalUri, reportIndex, metrics);
    const staticBindings = getScenarioBindings(
        bindingGraph,
        normalizedFeature,
        scenarioName,
        scenarioOrdinal
    );

    const bindingModuleRelativePaths = Array.from(
        new Set(staticBindings.map(b => b.moduleRelativePath))
    ).sort();
    const bindingModuleCanonicalUris = Array.from(
        new Set(staticBindings.map(b => b.moduleCanonicalUri))
    ).sort();
    const bindingSymbolNames = Array.from(
        new Set(staticBindings.map(b => b.functionName).filter((n): n is string => Boolean(n)))
    ).sort();

    const normalizedScenarioName = normalizeScenarioNameForIdentity(scenarioName);
    const lineIndex = reportIndex?.byFeatureCanonicalUri
        .get(normalizedFeature)
        ?.byScenarioLine.get(scenarioLine);
    const sameLineItems = lineIndex?.items ?? [];
    const isOutlineKind = kind === 'outline' || kind === 'example';
    // Match scenario items strictly by verified (featureCanonicalUri, scenarioLine, identity)
    // using the precomputed immutable index instead of rescanning the full report per row.
    const exactEntry = normalizedScenarioName
        ? lineIndex?.byNormalizedScenarioName.get(normalizedScenarioName)
        : undefined;
    let matchedCollected: readonly PytestBddCollectedItem[] = exactEntry?.items ?? [];
    let precomputedRowIndex: PytestBddScenarioRowIndex | undefined = exactEntry?.rowIndex;
    if (matchedCollected.length === 0 && isOutlineKind && lineIndex && lineIndex.outlineItems.length > 0) {
        matchedCollected = lineIndex.outlineItems.filter(item =>
            collectedItemMatchesScenarioIdentity({
                item,
                scenarioName: normalizedScenarioName,
                scenarioLine,
                isOutline: true,
                staticBindings
            })
        );
        precomputedRowIndex = undefined;
    }
    const hasContradictorySameLineItems = matchedCollected.length === 0 && sameLineItems.length > 0;

    const baseLabel = kind === 'outline' ? 'Scenario Outline' : kind === 'example' ? 'Example' : 'Scenario';
    const dynamicBindingPossible = bindingGraph.hasDynamicBindings;

    if (hasContradictorySameLineItems) {
        const collectedNames = Array.from(
            new Set(
                sameLineItems
                    .map(i => normalizeScenarioNameForIdentity(i.scenarioName))
                    .filter(Boolean)
            )
        );
        const mismatchDetail =
            collectedNames.length > 0
                ? `Collected pytest-bdd metadata at line ${scenarioLine} belongs to "${collectedNames.join('", "')}", not "${normalizedScenarioName || 'Unnamed Scenario'}".`
                : `Collected pytest-bdd metadata at line ${scenarioLine} does not match "${normalizedScenarioName || 'Unnamed Scenario'}".`;
        const bindingLocations = resolvePytestBddBindingLocations(staticBindings, []);
        const metadata: TestItemFrameworkMetadata = Object.freeze({
            frameworkId: 'pytest-bdd',
            projectRootCanonicalUri,
            state: 'static_uncollected',
            runnable: false,
            nonRunnableReason: `${mismatchDetail} Refresh or recollect pytest-bdd in a trusted workspace before running or debugging.`,
            bindingModuleRelativePaths: Object.freeze(bindingModuleRelativePaths),
            bindingModuleCanonicalUris: Object.freeze(bindingModuleCanonicalUris),
            bindingSymbolNames: Object.freeze(bindingSymbolNames),
            ...(bindingLocations.length > 0 ? { bindingLocations } : {}),
            collectedNodeIds: Object.freeze([]),
            customParameterIds: Object.freeze([]),
            ...(collectionReport?.collectionId ? { collectionId: collectionReport.collectionId } : {}),
            stale: true,
            dynamicBindingPossible,
            hasUnresolvedDynamicMetadata: false
        });
        return Object.freeze({
            metadata,
            description: `${baseLabel} · pytest-bdd (stale · recollection required)`
        });
    }

    let bindingCount: number | undefined;
    let fixtureMultiplicationFactor: number | undefined;

    // For an individual Scenario Outline example row, narrow strictly via exact
    // full-schema, duplicate-aware & fixture-multiplication-aware row resolution.
    if (kind === 'example' && exampleRow && matchedCollected.length > 0) {
        const rowRes = resolvePytestBddRowItems(matchedCollected, exampleRow, {
            scenarioRowIndex: precomputedRowIndex,
            metrics
        });
        if (rowRes.status === 'ambiguous' || rowRes.status === 'unmatched') {
            const stateTag = rowRes.status === 'ambiguous' ? 'ambiguous' : 'unresolved';
            const metadata: TestItemFrameworkMetadata = Object.freeze({
                frameworkId: 'pytest-bdd',
                projectRootCanonicalUri,
                state: 'static_uncollected',
                runnable: false,
                nonRunnableReason:
                    rowRes.reason ||
                    (rowRes.status === 'ambiguous'
                        ? `Cannot unambiguously map Examples row #${exampleRow.rowIndexInOutline + 1}; refusing to broaden scope.`
                        : `Examples row #${exampleRow.rowIndexInOutline + 1} did not match any collected pytest-bdd nodeid; refusing to broaden scope.`),
                bindingModuleRelativePaths: Object.freeze(bindingModuleRelativePaths),
                bindingModuleCanonicalUris: Object.freeze(bindingModuleCanonicalUris),
                bindingSymbolNames: Object.freeze(bindingSymbolNames),
                collectedNodeIds: Object.freeze([]),
                customParameterIds: Object.freeze([]),
                ...(collectionReport?.collectionId ? { collectionId: collectionReport.collectionId } : {}),
                ...(isCollectionStale ? { stale: true } : {}),
                dynamicBindingPossible,
                hasUnresolvedDynamicMetadata: true
            });
            return Object.freeze({
                metadata,
                description: `${baseLabel} · pytest-bdd (${stateTag})`
            });
        }
        matchedCollected = rowRes.items;
        bindingCount = rowRes.bindingCount;
        fixtureMultiplicationFactor = rowRes.fixtureMultiplicationFactor;
    } else if (matchedCollected.length > 0) {
        if (precomputedRowIndex) {
            bindingCount = precomputedRowIndex.bindingGroups.length;
        } else {
            const distinctBindings = new Set(
                matchedCollected.map(
                    i => `${i.moduleCanonicalUri || i.modulePath || i.moduleRelPath || ''}::${i.functionName}`
                )
            );
            bindingCount = distinctBindings.size;
        }
        if (
            kind === 'scenario' &&
            bindingCount > 0 &&
            matchedCollected.length > bindingCount
        ) {
            fixtureMultiplicationFactor = Math.ceil(matchedCollected.length / bindingCount);
        }
    }

    if (matchedCollected.length > 0) {
        const unrepresentableItem = matchedCollected.find(i => i.nodeidUnrepresentable);
        if (unrepresentableItem) {
            const metadata: TestItemFrameworkMetadata = Object.freeze({
                frameworkId: 'pytest-bdd',
                projectRootCanonicalUri,
                state: 'static_uncollected',
                runnable: false,
                nonRunnableReason:
                    unrepresentableItem.unrepresentableNodeIdReason ||
                    'Collected pytest nodeid exceeds the unified transport limit and cannot be executed safely.',
                bindingModuleRelativePaths: Object.freeze(bindingModuleRelativePaths),
                bindingModuleCanonicalUris: Object.freeze(bindingModuleCanonicalUris),
                bindingSymbolNames: Object.freeze(bindingSymbolNames),
                collectedNodeIds: Object.freeze([]),
                customParameterIds: Object.freeze([]),
                ...(collectionReport?.collectionId ? { collectionId: collectionReport.collectionId } : {}),
                ...(isCollectionStale ? { stale: true } : {}),
                dynamicBindingPossible,
                hasUnresolvedDynamicMetadata: true
            });
            return Object.freeze({
                metadata,
                description: `${baseLabel} · pytest-bdd (unrepresentable nodeid)`
            });
        }

        const collectedNodeIds = matchedCollected.map(i => i.nodeid);
        const customParameterIds = Array.from(
            new Set(matchedCollected.map(i => i.callspecId).filter((id): id is string => Boolean(id)))
        );
        const bindingLocations = resolvePytestBddBindingLocations(staticBindings, matchedCollected);
        const effectiveBindingModuleRelativePaths =
            bindingModuleRelativePaths.length > 0
                ? bindingModuleRelativePaths
                : Array.from(
                      new Set(
                          bindingLocations
                              .map(l => l.moduleRelativePath)
                              .filter(Boolean)
                      )
                  ).sort();
        const effectiveBindingModuleCanonicalUris =
            bindingModuleCanonicalUris.length > 0
                ? bindingModuleCanonicalUris
                : Array.from(
                      new Set(
                          bindingLocations
                              .map(l => l.moduleCanonicalUri)
                              .filter(Boolean)
                      )
                  ).sort();
        const effectiveBindingSymbolNames =
            bindingSymbolNames.length > 0
                ? bindingSymbolNames
                : Array.from(
                      new Set(
                          bindingLocations
                              .map(l => l.symbolName)
                              .filter((n): n is string => Boolean(n))
                      )
                  ).sort();
        const modHint = formatBindingModulesShort(effectiveBindingModuleRelativePaths);
        const allLinesUnavailable =
            staticBindings.length === 0 &&
            bindingLocations.length > 0 &&
            bindingLocations.every(l => l.lineUnavailable === true);
        const paramHint =
            customParameterIds.length === 1
                ? `[${customParameterIds[0]}]`
                : customParameterIds.length > 1
                  ? `${customParameterIds.length} variants`
                  : '';

        const descParts = [baseLabel, 'pytest-bdd'];
        if (modHint) {
            descParts.push(allLinesUnavailable ? `${modHint} (line unavailable)` : modHint);
        }
        if (bindingCount && bindingCount > 1) {
            descParts.push(`${bindingCount} bindings`);
        }
        if (paramHint) {
            descParts.push(paramHint);
        } else if (fixtureMultiplicationFactor && fixtureMultiplicationFactor > 1) {
            descParts.push(`${collectedNodeIds.length} invocations`);
        }
        if (isCollectionStale) {
            descParts.push('stale');
        }

        const metadata: TestItemFrameworkMetadata = Object.freeze({
            frameworkId: 'pytest-bdd',
            projectRootCanonicalUri,
            state: 'collected',
            runnable: true,
            bindingModuleRelativePaths: Object.freeze(effectiveBindingModuleRelativePaths),
            bindingModuleCanonicalUris: Object.freeze(effectiveBindingModuleCanonicalUris),
            bindingSymbolNames: Object.freeze(effectiveBindingSymbolNames),
            bindingLocations,
            collectedNodeIds: Object.freeze(collectedNodeIds),
            customParameterIds: Object.freeze(customParameterIds),
            ...(collectionReport?.collectionId ? { collectionId: collectionReport.collectionId } : {}),
            ...(matchedCollected.length === 1 && matchedCollected[0].logicalCase
                ? { logicalCaseId: matchedCollected[0].logicalCase.id }
                : {}),
            ...(isCollectionStale ? { stale: true } : {}),
            ...(bindingCount !== undefined ? { bindingCount } : {}),
            ...(fixtureMultiplicationFactor !== undefined ? { fixtureMultiplicationFactor } : {}),
            dynamicBindingPossible,
            hasUnresolvedDynamicMetadata: matchedCollected.some(i => i.dynamicMetadataUnresolved)
        });
        return Object.freeze({
            metadata,
            description: descParts.join(' · ')
        });
    }

    if (collectionReport && collectionReport.collectionErrors.length > 0) {
        const firstErr = collectionReport.collectionErrors[0]?.message || 'pytest collection failed';
        const metadata: TestItemFrameworkMetadata = Object.freeze({
            frameworkId: 'pytest-bdd',
            projectRootCanonicalUri,
            state: 'collection_error',
            runnable: false,
            nonRunnableReason: `Cannot run "${scenarioName}" because pytest-bdd collection failed: ${firstErr}`,
            bindingModuleRelativePaths: Object.freeze(bindingModuleRelativePaths),
            bindingModuleCanonicalUris: Object.freeze(bindingModuleCanonicalUris),
            bindingSymbolNames: Object.freeze(bindingSymbolNames),
            collectedNodeIds: Object.freeze([]),
            customParameterIds: Object.freeze([]),
            ...(collectionReport.collectionId ? { collectionId: collectionReport.collectionId } : {}),
            dynamicBindingPossible,
            hasUnresolvedDynamicMetadata: false
        });
        return Object.freeze({
            metadata,
            description: `${baseLabel} · pytest-bdd (collection error)`
        });
    }

    if (staticBindings.length > 0) {
        const modHint = formatBindingModulesShort(bindingModuleRelativePaths);
        const bindingLocations = resolvePytestBddBindingLocations(staticBindings, []);
        const metadata: TestItemFrameworkMetadata = Object.freeze({
            frameworkId: 'pytest-bdd',
            projectRootCanonicalUri,
            state: 'static_uncollected',
            runnable: false,
            nonRunnableReason: `Cannot run "${scenarioName}" until exact pytest nodeids are collected. Click Refresh in Testing Explorer (in a trusted workspace) to collect pytest-bdd scenarios.`,
            bindingModuleRelativePaths: Object.freeze(bindingModuleRelativePaths),
            bindingModuleCanonicalUris: Object.freeze(bindingModuleCanonicalUris),
            bindingSymbolNames: Object.freeze(bindingSymbolNames),
            bindingLocations,
            collectedNodeIds: Object.freeze([]),
            customParameterIds: Object.freeze([]),
            dynamicBindingPossible,
            hasUnresolvedDynamicMetadata: false
        });
        return Object.freeze({
            metadata,
            description: modHint
                ? `${baseLabel} · pytest-bdd (uncollected · ${modHint})`
                : `${baseLabel} · pytest-bdd (uncollected)`
        });
    }

    const metadata: TestItemFrameworkMetadata = Object.freeze({
        frameworkId: 'pytest-bdd',
        projectRootCanonicalUri,
        state: 'unbound',
        runnable: false,
        nonRunnableReason: dynamicBindingPossible
            ? `Scenario "${scenarioName}" has no static pytest-bdd binding. Dynamic bindings exist; refresh Testing Explorer in a trusted workspace to collect exact nodeids.`
            : `Scenario "${scenarioName}" is not bound by any @scenario(...) decorator or scenarios(...) call and cannot be run.`,
        bindingModuleRelativePaths: Object.freeze([]),
        bindingModuleCanonicalUris: Object.freeze([]),
        bindingSymbolNames: Object.freeze([]),
        collectedNodeIds: Object.freeze([]),
        customParameterIds: Object.freeze([]),
        dynamicBindingPossible,
        hasUnresolvedDynamicMetadata: false
    });
    return Object.freeze({
        metadata,
        description: `${baseLabel} · pytest-bdd (unbound)`
    });
}
