import {
    DetectionConfidence,
    FrameworkOperationResult,
    ProjectDetectionEvidence
} from './contracts';
import {
    CanonicalUriOptions,
    areResourcesEqual,
    canonicalizeResourceUri,
    getRelativePathWithinRoot,
    isCanonicalUriUnderRoot,
    isResourceUriCaseSensitive
} from '../utils/uriCanonicalizer';

export type FrameworkOwnershipStatus = 'resolved' | 'ambiguous' | 'unknown' | 'error';

export type FrameworkOwnershipScope = 'project' | 'feature';

export type FrameworkOwnershipSource =
    | 'explicit_feature_override'
    | 'explicit_project_override'
    | 'static_binding'
    | 'static_evidence';

export type FrameworkOwnershipAmbiguityCode =
    | 'MULTIPLE_STATIC_FRAMEWORKS'
    | 'ADAPTER_REPORTED_AMBIGUITY'
    | 'CONFLICTING_FEATURE_BINDINGS'
    | 'PROJECT_FEATURE_CONFLICT';

export type FrameworkOwnershipUnknownCode =
    | 'NO_OWNING_PROJECT'
    | 'MISSING_CONFIGURATION'
    | 'NO_STATIC_EVIDENCE'
    | 'INSUFFICIENT_STATIC_EVIDENCE';

export type FrameworkOwnershipErrorCode =
    | 'INVALID_EXPLICIT_FRAMEWORK'
    | 'DETECTION_ERROR';

export interface FeatureFrameworkBinding {
    /** Feature URI (raw or canonical) referenced by this binding. */
    readonly featureCanonicalUri: string;
    /** Framework owning this binding (e.g., `'behave'`, `'pytest-bdd'`). */
    readonly frameworkId: string;
    /** Stable identifier for this binding (e.g., module path + test function name). */
    readonly bindingId: string;
    /** Optional canonical URI of the file declaring the binding. */
    readonly bindingSourceCanonicalUri?: string;
    /** Optional static confidence of the binding (defaults to `'high'`). */
    readonly confidence?: DetectionConfidence;
    /** Optional explanation for diagnostics. */
    readonly reason?: string;
}

export interface FrameworkProjectDescriptor {
    /** Project root URI (workspace folder or nested project root). */
    readonly projectRootCanonicalUri: string;
    /** Optional human-readable project label for routing diagnostics. */
    readonly label?: string;
    /**
     * Optional explicit framework override from project/workspace configuration.
     * `'auto'`, empty, or omitted defers to reliable static evidence.
     */
    readonly explicitFramework?: string;
    /**
     * Optional explicit per-feature framework overrides keyed by canonical feature URI
     * or project-relative path (forward-slash normalized).
     */
    readonly featureFrameworkOverrides?: Readonly<Record<string, string>>;
    /** Static detection results reported by registered framework adapters for this project. */
    readonly staticEvidence?: ReadonlyArray<FrameworkOperationResult<ProjectDetectionEvidence>>;
    /** Optional static feature bindings discovered inside this project. */
    readonly featureBindings?: readonly FeatureFrameworkBinding[];
}

export interface FrameworkOwnershipErrorDetail {
    readonly frameworkId: string;
    readonly code: string;
    readonly message: string;
}

export interface ResolvedFrameworkOwnership {
    readonly status: 'resolved';
    readonly scope: FrameworkOwnershipScope;
    readonly projectRootCanonicalUri: string;
    readonly featureCanonicalUri?: string;
    readonly frameworkId: string;
    readonly source: FrameworkOwnershipSource;
    readonly confidence: DetectionConfidence;
    readonly bindingIds: readonly string[];
    readonly hasMultipleBindings: boolean;
    readonly reasons: readonly string[];
    readonly notes: readonly string[];
}

export interface AmbiguousFrameworkOwnership {
    readonly status: 'ambiguous';
    readonly scope: FrameworkOwnershipScope;
    readonly projectRootCanonicalUri: string;
    readonly featureCanonicalUri?: string;
    readonly code: FrameworkOwnershipAmbiguityCode;
    readonly candidateFrameworkIds: readonly string[];
    readonly bindingIds: readonly string[];
    readonly requiresSelection: true;
    readonly reasons: readonly string[];
    readonly remediation: string;
}

export interface UnknownFrameworkOwnership {
    readonly status: 'unknown';
    readonly scope: FrameworkOwnershipScope;
    readonly projectRootCanonicalUri?: string;
    readonly featureCanonicalUri?: string;
    readonly code: FrameworkOwnershipUnknownCode;
    readonly candidateFrameworkIds: readonly string[];
    readonly requiresSelection: boolean;
    readonly reasons: readonly string[];
    readonly remediation: string;
}

export interface ErrorFrameworkOwnership {
    readonly status: 'error';
    readonly scope: FrameworkOwnershipScope;
    readonly projectRootCanonicalUri: string;
    readonly featureCanonicalUri?: string;
    readonly code: FrameworkOwnershipErrorCode;
    readonly invalidFrameworkId?: string;
    readonly errors: readonly FrameworkOwnershipErrorDetail[];
    readonly reasons: readonly string[];
    readonly remediation: string;
}

export type FrameworkOwnershipResult =
    | ResolvedFrameworkOwnership
    | AmbiguousFrameworkOwnership
    | UnknownFrameworkOwnership
    | ErrorFrameworkOwnership;

export interface FrameworkOwnershipOptions {
    /**
     * Optional set or list of recognized framework IDs used to validate explicit overrides.
     * When provided, an explicit override not in this set returns `status: 'error'`
     * instead of silently accepting typos or falling back to Behave.
     */
    readonly knownFrameworkIds?: ReadonlySet<string> | readonly string[];
    /** Optional platform/case-sensitivity options forwarded to `uriCanonicalizer`. */
    readonly uriOptions?: CanonicalUriOptions;
}

export interface FrameworkRoutingDiagnostic {
    readonly scope: FrameworkOwnershipScope;
    readonly projectRootCanonicalUri?: string;
    readonly label?: string;
    readonly featureCanonicalUri?: string;
    readonly status: FrameworkOwnershipStatus;
    readonly frameworkId?: string;
    readonly source?: FrameworkOwnershipSource;
    readonly confidence?: DetectionConfidence;
    readonly code?: string;
    readonly candidateFrameworkIds?: readonly string[];
    readonly bindingIds?: readonly string[];
    readonly hasMultipleBindings?: boolean;
    readonly summary: string;
    readonly reasons: readonly string[];
    readonly remediation?: string;
}

const RELIABLE_CONFIDENCES: ReadonlySet<DetectionConfidence> = new Set([
    'explicit',
    'high',
    'medium'
]);

const CONFIDENCE_RANK: Readonly<Record<DetectionConfidence, number>> = {
    explicit: 4,
    high: 3,
    medium: 2,
    low: 1,
    none: 0
};

export function normalizeFrameworkIdentifier(value: string | undefined | null): string {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * Normalizes an explicit framework configuration override.
 * Empty values and `'auto'` signify automatic resolution (`undefined`).
 */
export function normalizeFrameworkOverride(value: string | undefined | null): string | undefined {
    const normalized = normalizeFrameworkIdentifier(value);
    if (!normalized || normalized === 'auto') {
        return undefined;
    }
    return normalized;
}

function toKnownFrameworkSet(
    known: ReadonlySet<string> | readonly string[] | undefined
): ReadonlySet<string> | undefined {
    if (!known) {
        return undefined;
    }
    const out = new Set<string>();
    for (const id of known) {
        const normalized = normalizeFrameworkIdentifier(id);
        if (normalized) {
            out.add(normalized);
        }
    }
    return out;
}

function validateExplicitFramework(
    frameworkId: string,
    knownSet: ReadonlySet<string> | undefined,
    scope: FrameworkOwnershipScope,
    projectRootCanonicalUri: string,
    featureCanonicalUri?: string
): ErrorFrameworkOwnership | undefined {
    if (!knownSet || knownSet.has(frameworkId)) {
        return undefined;
    }
    const available = Array.from(knownSet).sort();
    const availableText = available.length > 0 ? available.join(', ') : '(none registered)';
    const message = `Configured framework '${frameworkId}' is not a recognized framework. Supported values: ${availableText}.`;
    return {
        status: 'error',
        scope,
        projectRootCanonicalUri,
        ...(featureCanonicalUri ? { featureCanonicalUri } : {}),
        code: 'INVALID_EXPLICIT_FRAMEWORK',
        invalidFrameworkId: frameworkId,
        errors: [
            {
                frameworkId,
                code: 'INVALID_EXPLICIT_FRAMEWORK',
                message
            }
        ],
        reasons: [message],
        remediation: `Update the project framework setting to one of: ${availableText} (or 'auto').`
    };
}

function highestConfidence(confidences: readonly DetectionConfidence[]): DetectionConfidence {
    let best: DetectionConfidence = 'none';
    for (const c of confidences) {
        if (CONFIDENCE_RANK[c] > CONFIDENCE_RANK[best]) {
            best = c;
        }
    }
    return best;
}

function dedupeSorted(values: readonly string[]): string[] {
    return Array.from(new Set(values.filter(v => v.length > 0))).sort();
}

function normalizeRelativeOverrideKey(rawKey: string): string {
    return rawKey.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function lookupFeatureFrameworkOverride(
    featureCanonicalUri: string,
    project: FrameworkProjectDescriptor,
    projectRootCanonicalUri: string,
    uriOptions?: CanonicalUriOptions
): string | undefined {
    const overrides = project.featureFrameworkOverrides;
    if (!overrides) {
        return undefined;
    }

    const relativePath = getRelativePathWithinRoot(
        featureCanonicalUri,
        projectRootCanonicalUri,
        uriOptions
    );
    const relativeNormalized = relativePath ? normalizeRelativeOverrideKey(relativePath) : undefined;
    const isCaseSensitive = isResourceUriCaseSensitive(featureCanonicalUri, uriOptions);

    // Match exact canonical URI first, then project-relative path
    for (const [rawKey, rawValue] of Object.entries(overrides)) {
        const trimmedKey = rawKey.trim();
        if (!trimmedKey) {
            continue;
        }
        if (areResourcesEqual(trimmedKey, featureCanonicalUri, uriOptions)) {
            return normalizeFrameworkOverride(rawValue);
        }
    }

    if (relativeNormalized) {
        for (const [rawKey, rawValue] of Object.entries(overrides)) {
            const normKey = normalizeRelativeOverrideKey(rawKey);
            if (!normKey) {
                continue;
            }
            const matches = isCaseSensitive
                ? normKey === relativeNormalized
                : normKey.toLowerCase() === relativeNormalized.toLowerCase();
            if (matches) {
                return normalizeFrameworkOverride(rawValue);
            }
        }
    }

    return undefined;
}

function collectFeatureBindings(
    featureCanonicalUri: string,
    project: FrameworkProjectDescriptor,
    uriOptions?: CanonicalUriOptions
): FeatureFrameworkBinding[] {
    const bindings = project.featureBindings;
    if (!bindings || bindings.length === 0) {
        return [];
    }
    return bindings.filter(b =>
        areResourcesEqual(b.featureCanonicalUri, featureCanonicalUri, uriOptions)
    );
}

/**
 * Resolves the deepest owning `FrameworkProjectDescriptor` for `targetUri`.
 * Uses canonical URI identity with strict `/` path-segment boundaries so sibling
 * prefixes (`/repo/app` vs `/repo/app2`) never collide and nested project roots
 * (`/monorepo/services/payments`) always win over enclosing roots (`/monorepo`).
 */
export function resolveOwningProjectDescriptor(
    targetUri: string,
    projects: readonly FrameworkProjectDescriptor[],
    uriOptions?: CanonicalUriOptions
): FrameworkProjectDescriptor | undefined {
    const canonicalTarget = canonicalizeResourceUri(targetUri, uriOptions);
    if (!canonicalTarget || projects.length === 0) {
        return undefined;
    }

    let bestProject: FrameworkProjectDescriptor | undefined;
    let bestLength = -1;

    for (const project of projects) {
        const canonicalRoot = canonicalizeResourceUri(project.projectRootCanonicalUri, uriOptions);
        if (!canonicalRoot) {
            continue;
        }
        if (isCanonicalUriUnderRoot(canonicalTarget, canonicalRoot, uriOptions)) {
            if (
                canonicalRoot.length > bestLength ||
                (canonicalRoot.length === bestLength &&
                    bestProject &&
                    canonicalRoot < canonicalizeResourceUri(bestProject.projectRootCanonicalUri, uriOptions))
            ) {
                bestLength = canonicalRoot.length;
                bestProject = project;
            }
        }
    }

    return bestProject;
}

/**
 * Deterministically resolves framework ownership for a single project root.
 *
 * Precedence:
 * 1. Explicit project configuration override (`explicitFramework`) — always wins over
 *    static evidence and detector errors; never falls back to Behave.
 * 2. Adapter detection errors — surfaced explicitly as `status: 'error'`.
 * 3. Reliable static evidence (`confidence` in `'explicit' | 'high' | 'medium'`) —
 *    single unambiguous framework resolves cleanly; multiple frameworks or
 *    adapter-flagged ambiguity return `status: 'ambiguous'` requiring selection.
 * 4. Weak/low-confidence or missing evidence — returns `status: 'unknown'`
 *    without guessing or falling back to Behave.
 */
export function resolveProjectFrameworkOwnership(
    project: FrameworkProjectDescriptor,
    options: FrameworkOwnershipOptions = {}
): FrameworkOwnershipResult {
    const projectRootCanonicalUri = canonicalizeResourceUri(
        project.projectRootCanonicalUri,
        options.uriOptions
    );
    const knownSet = toKnownFrameworkSet(options.knownFrameworkIds);

    // 1. Explicit configuration override wins before static evidence
    const explicitOverride = normalizeFrameworkOverride(project.explicitFramework);
    if (explicitOverride) {
        const validationError = validateExplicitFramework(
            explicitOverride,
            knownSet,
            'project',
            projectRootCanonicalUri
        );
        if (validationError) {
            return validationError;
        }
        return {
            status: 'resolved',
            scope: 'project',
            projectRootCanonicalUri,
            frameworkId: explicitOverride,
            source: 'explicit_project_override',
            confidence: 'explicit',
            bindingIds: [],
            hasMultipleBindings: false,
            reasons: [`Explicit project framework configuration selected '${explicitOverride}'.`],
            notes: []
        };
    }

    const staticEvidence = project.staticEvidence;
    if (!staticEvidence || staticEvidence.length === 0) {
        return {
            status: 'unknown',
            scope: 'project',
            projectRootCanonicalUri,
            code: 'MISSING_CONFIGURATION',
            candidateFrameworkIds: [],
            requiresSelection: true,
            reasons: [
                'No explicit framework configuration or static detection evidence is available for this project.'
            ],
            remediation: 'Configure an explicit framework for this project or provide static project markers.'
        };
    }

    // 2. Surface detector errors explicitly rather than silently falling back
    const detectionErrors: FrameworkOwnershipErrorDetail[] = [];
    for (const item of staticEvidence) {
        if (item.kind === 'error') {
            detectionErrors.push({
                frameworkId: normalizeFrameworkIdentifier(item.frameworkId) || item.frameworkId,
                code: item.code,
                message: item.message
            });
        }
    }
    if (detectionErrors.length > 0) {
        return {
            status: 'error',
            scope: 'project',
            projectRootCanonicalUri,
            code: 'DETECTION_ERROR',
            errors: detectionErrors,
            reasons: detectionErrors.map(
                e => `Static detection for '${e.frameworkId}' failed (${e.code}): ${e.message}`
            ),
            remediation: 'Fix the project detection error or set an explicit framework override for this project.'
        };
    }

    // 3. Evaluate static evidence by reliability tier
    const reliableByFramework = new Map<string, ProjectDetectionEvidence>();
    const weakByFramework = new Map<string, ProjectDetectionEvidence>();

    for (const item of staticEvidence) {
        if (item.kind !== 'ok' || !item.value.detected || item.value.confidence === 'none') {
            continue;
        }
        const fwId = normalizeFrameworkIdentifier(item.value.frameworkId || item.frameworkId);
        if (!fwId) {
            continue;
        }
        if (RELIABLE_CONFIDENCES.has(item.value.confidence)) {
            const existing = reliableByFramework.get(fwId);
            if (!existing || CONFIDENCE_RANK[item.value.confidence] > CONFIDENCE_RANK[existing.confidence]) {
                reliableByFramework.set(fwId, item.value);
            }
        } else {
            const existing = weakByFramework.get(fwId);
            if (!existing || CONFIDENCE_RANK[item.value.confidence] > CONFIDENCE_RANK[existing.confidence]) {
                weakByFramework.set(fwId, item.value);
            }
        }
    }

    const reliableIds = Array.from(reliableByFramework.keys()).sort();
    if (reliableIds.length > 1) {
        const reasons: string[] = [];
        for (const fwId of reliableIds) {
            const ev = reliableByFramework.get(fwId)!;
            const detail = ev.reasons.length > 0 ? ev.reasons.join('; ') : `confidence=${ev.confidence}`;
            reasons.push(`Detected '${fwId}' (${ev.confidence}): ${detail}`);
        }
        return {
            status: 'ambiguous',
            scope: 'project',
            projectRootCanonicalUri,
            code: 'MULTIPLE_STATIC_FRAMEWORKS',
            candidateFrameworkIds: reliableIds,
            bindingIds: [],
            requiresSelection: true,
            reasons,
            remediation: `Multiple BDD frameworks were detected (${reliableIds.join(', ')}). Select an explicit framework for this project to avoid ambiguous routing.`
        };
    }

    if (reliableIds.length === 1) {
        const fwId = reliableIds[0];
        const ev = reliableByFramework.get(fwId)!;
        if (ev.isAmbiguous) {
            return {
                status: 'ambiguous',
                scope: 'project',
                projectRootCanonicalUri,
                code: 'ADAPTER_REPORTED_AMBIGUITY',
                candidateFrameworkIds: [fwId],
                bindingIds: [],
                requiresSelection: true,
                reasons: ev.reasons.length > 0
                    ? [...ev.reasons]
                    : [`Detector for '${fwId}' reported ambiguous project ownership.`],
                remediation: `Confirm and configure an explicit framework override for this project.`
            };
        }
        return {
            status: 'resolved',
            scope: 'project',
            projectRootCanonicalUri,
            frameworkId: fwId,
            source: 'static_evidence',
            confidence: ev.confidence,
            bindingIds: [],
            hasMultipleBindings: false,
            reasons: ev.reasons.length > 0
                ? [...ev.reasons]
                : [`Static evidence detected '${fwId}' (${ev.confidence}).`],
            notes: []
        };
    }

    // 4. Low-confidence-only evidence remains unknown (no silent guess)
    const weakIds = Array.from(weakByFramework.keys()).sort();
    if (weakIds.length > 0) {
        const reasons: string[] = [];
        for (const fwId of weakIds) {
            const ev = weakByFramework.get(fwId)!;
            const detail = ev.reasons.length > 0 ? ev.reasons.join('; ') : 'low-confidence signal';
            reasons.push(`Weak signal for '${fwId}' (low): ${detail}`);
        }
        return {
            status: 'unknown',
            scope: 'project',
            projectRootCanonicalUri,
            code: 'INSUFFICIENT_STATIC_EVIDENCE',
            candidateFrameworkIds: weakIds,
            requiresSelection: true,
            reasons,
            remediation: `Only low-confidence signals were found (${weakIds.join(', ')}). Configure an explicit framework for this project.`
        };
    }

    return {
        status: 'unknown',
        scope: 'project',
        projectRootCanonicalUri,
        code: 'NO_STATIC_EVIDENCE',
        candidateFrameworkIds: [],
        requiresSelection: true,
        reasons: ['No supported BDD framework markers were detected in this project.'],
        remediation: 'Configure an explicit framework for this project or add framework project files.'
    };
}

/**
 * Deterministically resolves framework ownership for a specific feature URI across
 * single-root, mixed multi-root, and nested project layouts.
 *
 * Precedence:
 * 1. Deepest owning project root (via canonical URI containment).
 * 2. Explicit per-feature override (`featureFrameworkOverrides`).
 * 3. Explicit project override (`explicitFramework`) — wins over static evidence
 *    and bindings; never silently falls back to Behave.
 * 4. Project-level `error` or `ambiguous` states propagate to features.
 * 5. Static feature bindings (detects multi-framework binding collisions and
 *    project-vs-feature conflicts; preserves multi-binding metadata within a
 *    single framework).
 * 6. Project-level static ownership (`resolved` or `unknown`).
 */
export function resolveFeatureFrameworkOwnership(
    featureUri: string,
    projects: readonly FrameworkProjectDescriptor[],
    options: FrameworkOwnershipOptions = {}
): FrameworkOwnershipResult {
    const featureCanonicalUri = canonicalizeResourceUri(featureUri, options.uriOptions);
    const knownSet = toKnownFrameworkSet(options.knownFrameworkIds);

    const owningProject = resolveOwningProjectDescriptor(
        featureCanonicalUri,
        projects,
        options.uriOptions
    );
    if (!owningProject) {
        return {
            status: 'unknown',
            scope: 'feature',
            featureCanonicalUri,
            code: 'NO_OWNING_PROJECT',
            candidateFrameworkIds: [],
            requiresSelection: true,
            reasons: [`Feature '${featureCanonicalUri}' does not belong to any registered project root.`],
            remediation: 'Open the enclosing project folder or configure framework ownership explicitly.'
        };
    }

    const projectRootCanonicalUri = canonicalizeResourceUri(
        owningProject.projectRootCanonicalUri,
        options.uriOptions
    );
    const matchingBindings = collectFeatureBindings(
        featureCanonicalUri,
        owningProject,
        options.uriOptions
    );

    const collectBindingsForFramework = (fwId: string): string[] =>
        dedupeSorted(
            matchingBindings
                .filter(b => normalizeFrameworkIdentifier(b.frameworkId) === fwId)
                .map(b => b.bindingId)
        );

    // 1. Explicit per-feature override
    const featureOverride = lookupFeatureFrameworkOverride(
        featureCanonicalUri,
        owningProject,
        projectRootCanonicalUri,
        options.uriOptions
    );
    if (featureOverride) {
        const validationError = validateExplicitFramework(
            featureOverride,
            knownSet,
            'feature',
            projectRootCanonicalUri,
            featureCanonicalUri
        );
        if (validationError) {
            return validationError;
        }
        const fwBindings = collectBindingsForFramework(featureOverride);
        const notes: string[] = [];
        if (fwBindings.length > 1) {
            notes.push(
                `Feature is referenced by ${fwBindings.length} '${featureOverride}' bindings (${fwBindings.join(', ')}).`
            );
        }
        return {
            status: 'resolved',
            scope: 'feature',
            projectRootCanonicalUri,
            featureCanonicalUri,
            frameworkId: featureOverride,
            source: 'explicit_feature_override',
            confidence: 'explicit',
            bindingIds: fwBindings,
            hasMultipleBindings: fwBindings.length > 1,
            reasons: [`Explicit feature framework override selected '${featureOverride}'.`],
            notes
        };
    }

    // 2. Explicit project override
    const projectOverride = normalizeFrameworkOverride(owningProject.explicitFramework);
    if (projectOverride) {
        const validationError = validateExplicitFramework(
            projectOverride,
            knownSet,
            'feature',
            projectRootCanonicalUri,
            featureCanonicalUri
        );
        if (validationError) {
            return validationError;
        }
        const fwBindings = collectBindingsForFramework(projectOverride);
        const notes: string[] = [];
        if (fwBindings.length > 1) {
            notes.push(
                `Feature is referenced by ${fwBindings.length} '${projectOverride}' bindings (${fwBindings.join(', ')}).`
            );
        }
        return {
            status: 'resolved',
            scope: 'feature',
            projectRootCanonicalUri,
            featureCanonicalUri,
            frameworkId: projectOverride,
            source: 'explicit_project_override',
            confidence: 'explicit',
            bindingIds: fwBindings,
            hasMultipleBindings: fwBindings.length > 1,
            reasons: [`Explicit project framework configuration selected '${projectOverride}'.`],
            notes
        };
    }

    // 3. Project-level static ownership
    const projectResult = resolveProjectFrameworkOwnership(owningProject, options);
    const allBindingIds = dedupeSorted(matchingBindings.map(b => b.bindingId));

    if (projectResult.status === 'error') {
        return {
            ...projectResult,
            scope: 'feature',
            featureCanonicalUri
        };
    }

    if (projectResult.status === 'ambiguous') {
        return {
            ...projectResult,
            scope: 'feature',
            featureCanonicalUri,
            bindingIds: allBindingIds
        };
    }

    // 4. Static feature bindings
    if (matchingBindings.length > 0) {
        const bindingFrameworkIds = dedupeSorted(
            matchingBindings.map(b => normalizeFrameworkIdentifier(b.frameworkId))
        );

        if (bindingFrameworkIds.length > 1) {
            return {
                status: 'ambiguous',
                scope: 'feature',
                projectRootCanonicalUri,
                featureCanonicalUri,
                code: 'CONFLICTING_FEATURE_BINDINGS',
                candidateFrameworkIds: bindingFrameworkIds,
                bindingIds: allBindingIds,
                requiresSelection: true,
                reasons: [
                    `Feature is referenced by bindings from multiple frameworks (${bindingFrameworkIds.join(', ')}): ${allBindingIds.join(', ')}.`
                ],
                remediation: `Set an explicit feature or project framework override (${bindingFrameworkIds.join(' or ')}) to resolve binding ambiguity.`
            };
        }

        const bindingFw = bindingFrameworkIds[0];
        if (projectResult.status === 'resolved' && projectResult.frameworkId !== bindingFw) {
            const candidates = dedupeSorted([projectResult.frameworkId, bindingFw]);
            return {
                status: 'ambiguous',
                scope: 'feature',
                projectRootCanonicalUri,
                featureCanonicalUri,
                code: 'PROJECT_FEATURE_CONFLICT',
                candidateFrameworkIds: candidates,
                bindingIds: allBindingIds,
                requiresSelection: true,
                reasons: [
                    `Project static evidence detected '${projectResult.frameworkId}', but feature has static binding(s) for '${bindingFw}' (${allBindingIds.join(', ')}).`
                ],
                remediation: `Configure an explicit framework override for the project or feature (${candidates.join(' or ')}).`
            };
        }

        const confidence = highestConfidence(
            matchingBindings.map(b => b.confidence ?? 'high')
        );
        const notes: string[] = [];
        if (allBindingIds.length > 1) {
            notes.push(
                `Feature is referenced by ${allBindingIds.length} '${bindingFw}' bindings (${allBindingIds.join(', ')}).`
            );
        }
        return {
            status: 'resolved',
            scope: 'feature',
            projectRootCanonicalUri,
            featureCanonicalUri,
            frameworkId: bindingFw,
            source: 'static_binding',
            confidence,
            bindingIds: allBindingIds,
            hasMultipleBindings: allBindingIds.length > 1,
            reasons: matchingBindings.map(
                b => b.reason || `Static '${bindingFw}' binding '${b.bindingId}' references this feature.`
            ),
            notes
        };
    }

    // 5. No feature bindings -> inherit project static ownership
    if (projectResult.status === 'resolved') {
        return {
            ...projectResult,
            scope: 'feature',
            featureCanonicalUri
        };
    }

    return {
        ...projectResult,
        scope: 'feature',
        featureCanonicalUri
    };
}

export interface ProjectFrameworkScope {
    readonly projectRootCanonicalUri: string;
    readonly frameworkId: string;
}

/**
 * Builds the canonical composite key isolating caches and settings by
 * `(projectRootCanonicalUri, frameworkId)`.
 */
export function buildProjectFrameworkScopeKey(
    projectRootUri: string,
    frameworkId: string,
    uriOptions?: CanonicalUriOptions
): string {
    const canonicalRoot = canonicalizeResourceUri(projectRootUri, uriOptions);
    const normalizedFw = normalizeFrameworkIdentifier(frameworkId);
    if (!canonicalRoot) {
        throw new Error('projectRootUri must be a non-empty URI or path.');
    }
    if (!normalizedFw) {
        throw new Error('frameworkId must be a non-empty string.');
    }
    return `${canonicalRoot}::${normalizedFw}`;
}

/**
 * In-memory cache strictly partitioned by `(projectRootCanonicalUri, frameworkId)`.
 * Guarantees zero cross-project and zero cross-framework contamination, including
 * nested project roots (evicting a parent project never evicts its nested sub-project).
 */
export class ScopedProjectFrameworkCache<T> {
    private readonly entries = new Map<string, { scope: ProjectFrameworkScope; value: T }>();

    constructor(private readonly uriOptions?: CanonicalUriOptions) {}

    public get size(): number {
        return this.entries.size;
    }

    public get(projectRootUri: string, frameworkId: string): T | undefined {
        const key = buildProjectFrameworkScopeKey(projectRootUri, frameworkId, this.uriOptions);
        return this.entries.get(key)?.value;
    }

    public has(projectRootUri: string, frameworkId: string): boolean {
        const key = buildProjectFrameworkScopeKey(projectRootUri, frameworkId, this.uriOptions);
        return this.entries.has(key);
    }

    public set(projectRootUri: string, frameworkId: string, value: T): void {
        const canonicalRoot = canonicalizeResourceUri(projectRootUri, this.uriOptions);
        const normalizedFw = normalizeFrameworkIdentifier(frameworkId);
        const key = buildProjectFrameworkScopeKey(canonicalRoot, normalizedFw, this.uriOptions);
        this.entries.set(key, {
            scope: {
                projectRootCanonicalUri: canonicalRoot,
                frameworkId: normalizedFw
            },
            value
        });
    }

    public delete(projectRootUri: string, frameworkId: string): boolean {
        const key = buildProjectFrameworkScopeKey(projectRootUri, frameworkId, this.uriOptions);
        return this.entries.delete(key);
    }

    /**
     * Evicts all framework entries belonging to this exact `projectRootUri`
     * without affecting sibling or nested project roots.
     */
    public invalidateProject(projectRootUri: string): number {
        const canonicalRoot = canonicalizeResourceUri(projectRootUri, this.uriOptions);
        if (!canonicalRoot) {
            return 0;
        }
        let removed = 0;
        for (const [key, entry] of Array.from(this.entries.entries())) {
            if (entry.scope.projectRootCanonicalUri === canonicalRoot) {
                this.entries.delete(key);
                removed++;
            }
        }
        return removed;
    }

    /**
     * Evicts all project entries belonging to `frameworkId` without affecting other frameworks.
     */
    public invalidateFramework(frameworkId: string): number {
        const normalizedFw = normalizeFrameworkIdentifier(frameworkId);
        if (!normalizedFw) {
            return 0;
        }
        let removed = 0;
        for (const [key, entry] of Array.from(this.entries.entries())) {
            if (entry.scope.frameworkId === normalizedFw) {
                this.entries.delete(key);
                removed++;
            }
        }
        return removed;
    }

    public clear(): void {
        this.entries.clear();
    }

    public listScopes(): readonly ProjectFrameworkScope[] {
        return Array.from(this.entries.values())
            .map(e => e.scope)
            .sort((a, b) => {
                if (a.projectRootCanonicalUri !== b.projectRootCanonicalUri) {
                    return a.projectRootCanonicalUri < b.projectRootCanonicalUri ? -1 : 1;
                }
                return a.frameworkId < b.frameworkId ? -1 : (a.frameworkId > b.frameworkId ? 1 : 0);
            });
    }
}

/**
 * Settings container strictly partitioned by `(projectRootCanonicalUri, frameworkId)`
 * that merges immutable defaults with per-project/framework overrides without leaking
 * settings between roots or frameworks.
 */
export class ScopedProjectFrameworkSettings<T extends Record<string, unknown>> {
    private readonly overrides: ScopedProjectFrameworkCache<Readonly<Partial<T>>>;

    constructor(uriOptions?: CanonicalUriOptions) {
        this.overrides = new ScopedProjectFrameworkCache<Readonly<Partial<T>>>(uriOptions);
    }

    public set(projectRootUri: string, frameworkId: string, settings: Partial<T>): void {
        this.overrides.set(projectRootUri, frameworkId, Object.freeze({ ...settings }));
    }

    public getOverrides(projectRootUri: string, frameworkId: string): Readonly<Partial<T>> | undefined {
        return this.overrides.get(projectRootUri, frameworkId);
    }

    public getEffective(projectRootUri: string, frameworkId: string, defaults: Readonly<T>): Readonly<T> {
        const scoped = this.overrides.get(projectRootUri, frameworkId);
        if (!scoped) {
            return Object.freeze({ ...defaults });
        }
        return Object.freeze({ ...defaults, ...scoped });
    }

    public clearProject(projectRootUri: string): number {
        return this.overrides.invalidateProject(projectRootUri);
    }

    public clearFramework(frameworkId: string): number {
        return this.overrides.invalidateFramework(frameworkId);
    }

    public clear(): void {
        this.overrides.clear();
    }
}

/**
 * Converts a `FrameworkOwnershipResult` into a structured diagnostic suitable for
 * Output Channels, Health Dashboard inspection, and mixed-root troubleshooting.
 */
export function buildFrameworkRoutingDiagnostic(
    result: FrameworkOwnershipResult,
    label?: string
): FrameworkRoutingDiagnostic {
    const targetLabel = label || result.projectRootCanonicalUri || result.featureCanonicalUri || 'unknown';
    if (result.status === 'resolved') {
        const bindingSuffix = result.hasMultipleBindings
            ? ` (${result.bindingIds.length} bindings)`
            : '';
        return {
            scope: result.scope,
            projectRootCanonicalUri: result.projectRootCanonicalUri,
            label,
            featureCanonicalUri: result.featureCanonicalUri,
            status: 'resolved',
            frameworkId: result.frameworkId,
            source: result.source,
            confidence: result.confidence,
            bindingIds: result.bindingIds,
            hasMultipleBindings: result.hasMultipleBindings,
            summary: `[RESOLVED] ${targetLabel} -> ${result.frameworkId} (${result.source}, ${result.confidence})${bindingSuffix}`,
            reasons: [...result.reasons, ...result.notes]
        };
    }

    if (result.status === 'ambiguous') {
        return {
            scope: result.scope,
            projectRootCanonicalUri: result.projectRootCanonicalUri,
            label,
            featureCanonicalUri: result.featureCanonicalUri,
            status: 'ambiguous',
            code: result.code,
            candidateFrameworkIds: result.candidateFrameworkIds,
            bindingIds: result.bindingIds,
            summary: `[AMBIGUOUS:${result.code}] ${targetLabel} -> candidates: ${result.candidateFrameworkIds.join(', ')} (selection required)`,
            reasons: result.reasons,
            remediation: result.remediation
        };
    }

    if (result.status === 'unknown') {
        return {
            scope: result.scope,
            projectRootCanonicalUri: result.projectRootCanonicalUri,
            label,
            featureCanonicalUri: result.featureCanonicalUri,
            status: 'unknown',
            code: result.code,
            candidateFrameworkIds: result.candidateFrameworkIds,
            summary: `[UNKNOWN:${result.code}] ${targetLabel}`,
            reasons: result.reasons,
            remediation: result.remediation
        };
    }

    return {
        scope: result.scope,
        projectRootCanonicalUri: result.projectRootCanonicalUri,
        label,
        featureCanonicalUri: result.featureCanonicalUri,
        status: 'error',
        code: result.code,
        summary: `[ERROR:${result.code}] ${targetLabel}`,
        reasons: result.reasons,
        remediation: result.remediation
    };
}

/**
 * Formats one or more routing diagnostics into a deterministic, human-readable report
 * for mixed-root troubleshooting and manual validation.
 */
export function formatFrameworkRoutingDiagnostics(
    diagnostics: readonly FrameworkRoutingDiagnostic[]
): string {
    if (diagnostics.length === 0) {
        return 'No framework ownership diagnostics available.';
    }
    const lines: string[] = [];
    for (const diag of diagnostics) {
        lines.push(diag.summary);
        if (diag.featureCanonicalUri) {
            lines.push(`  feature: ${diag.featureCanonicalUri}`);
        }
        if (diag.projectRootCanonicalUri) {
            lines.push(`  project: ${diag.projectRootCanonicalUri}`);
        }
        for (const reason of diag.reasons) {
            lines.push(`  reason: ${reason}`);
        }
        if (diag.remediation) {
            lines.push(`  action: ${diag.remediation}`);
        }
    }
    return lines.join('\n');
}
