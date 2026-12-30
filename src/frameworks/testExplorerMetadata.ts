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
import { resolvePytestBddRowItems } from './pytestBddSelection';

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

function getCollectedItemsForFeature(
    report: PytestBddCollectionReport | undefined,
    featureCanonicalUri: string
): readonly PytestBddCollectedItem[] {
    if (!report) {
        return [];
    }
    const target = canonicalizeResourceUri(featureCanonicalUri);
    return report.items.filter(
        item => item.featureCanonicalUri && canonicalizeResourceUri(item.featureCanonicalUri) === target
    );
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
    readonly isCollectionStale?: boolean;
}): PytestBddFeatureTreeSummary {
    const {
        fileName,
        featureCanonicalUri,
        projectRootCanonicalUri,
        bindingGraph,
        collectionReport,
        isCollectionStale = false
    } = options;
    const normalizedFeature = canonicalizeResourceUri(featureCanonicalUri);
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

    const collectedForFeature = getCollectedItemsForFeature(collectionReport, normalizedFeature);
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
    readonly isCollectionStale?: boolean;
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
        isCollectionStale = false,
        exampleRow
    } = options;

    const normalizedFeature = canonicalizeResourceUri(featureCanonicalUri);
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

    const collectedForFeature = getCollectedItemsForFeature(collectionReport, normalizedFeature);
    // Match scenario items strictly by exact 1-based scenarioLine when available
    let matchedCollected = collectedForFeature.filter(
        item => item.scenarioLine === scenarioLine && item.scenarioName === scenarioName
    );
    if (matchedCollected.length === 0) {
        matchedCollected = collectedForFeature.filter(
            item => item.scenarioLine === scenarioLine
        );
    }

    const baseLabel = kind === 'outline' ? 'Scenario Outline' : kind === 'example' ? 'Example' : 'Scenario';
    const dynamicBindingPossible = bindingGraph.hasDynamicBindings;

    let bindingCount: number | undefined;
    let fixtureMultiplicationFactor: number | undefined;

    // For an individual Scenario Outline example row, narrow strictly via exact
    // full-schema, duplicate-aware & fixture-multiplication-aware row resolution.
    if (kind === 'example' && exampleRow && matchedCollected.length > 0) {
        const rowRes = resolvePytestBddRowItems(matchedCollected, exampleRow);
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
        matchedCollected = [...rowRes.items];
        bindingCount = rowRes.bindingCount;
        fixtureMultiplicationFactor = rowRes.fixtureMultiplicationFactor;
    } else if (matchedCollected.length > 0) {
        const distinctBindings = new Set(
            matchedCollected.map(
                i => `${i.moduleCanonicalUri || i.modulePath || i.moduleRelPath || ''}::${i.functionName}`
            )
        );
        bindingCount = distinctBindings.size;
        if (
            kind === 'scenario' &&
            distinctBindings.size > 0 &&
            matchedCollected.length > distinctBindings.size
        ) {
            fixtureMultiplicationFactor = Math.ceil(matchedCollected.length / distinctBindings.size);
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
