import * as vscode from 'vscode';
import {
    WorkspaceGraph,
    FeatureNode,
    RuleNode,
    ScenarioNode,
    BackgroundNode,
    ExampleNode,
    StepNode,
    StepDefNode
} from './graph';
import { ResourceIdentity } from './utils/resourceIdentity';
import { describeUnsupportedMatcher } from './unsupportedMatcherDiagnostics';
import {
    PytestBddAnalyzedFeatureInput,
    PytestBddRoutingProvider,
    PytestBddStaticSnapshotLike,
    analyzePytestBddFileImpact,
    extractAnalyzedFeatureFromGherkinDocument
} from './frameworks/pytestBddWorkspaceAnalytics';

type ImpactSeverity = 'Low' | 'Medium' | 'High';

export type ImpactDependencyKind =
    | 'unsupported_step_definition'
    | 'opaque_custom_type'
    | 'bounded_outline_expansion'
    | 'untracked_python_caller'
    | 'environment_hooks'
    | 'parse_error'
    | 'ambiguous_match'
    | 'missing_or_deleted_file'
    | 'unbound_feature'
    | 'dynamic_binding'
    | 'custom_parser'
    | 'dynamic_step_expression'
    | 'dynamic_plugin_or_fixture'
    | 'ambiguous_framework_ownership';

export interface UnsupportedImpactDependency {
    readonly kind: ImpactDependencyKind;
    readonly uri: string;
    readonly line?: number;
    readonly message: string;
}

export interface ImpactedCase {
    readonly id: string;
    readonly scenarioId: string;
    readonly featureId?: string;
    readonly uri: string;
    readonly line: number;
    readonly scenarioName: string;
    readonly isOutlineRow: boolean;
    readonly viaBackground: boolean;
    readonly viaSharedStep: boolean;
    readonly viaFixture?: boolean;
    readonly isAmbiguous: boolean;
}

export interface ImpactReport {
    affectedFeatures: number;
    affectedScenarios: number;
    affectedOutlineRows: number;
    severity: ImpactSeverity;
    scenarios: ScenarioNode[];
    affectedCases: ImpactedCase[];
    usages: StepNode[];
    sharedStepDefs: StepDefNode[];
    isAmbiguous: boolean;
    unsupportedDependencies: UnsupportedImpactDependency[];
    isIncomplete: boolean;
    affectedFixtures?: readonly string[];
    staticCompleteness?: 'complete' | 'partial';
}

interface MutableCaseState {
    id: string;
    scenarioId: string;
    featureId?: string;
    uri: string;
    line: number;
    scenarioName: string;
    isOutlineRow: boolean;
    viaBackground: boolean;
    viaSharedStep: boolean;
    viaFixture?: boolean;
    isAmbiguous: boolean;
}

function isEnvironmentUri(uriStr: string): boolean {
    const normalized = uriStr.replace(/\\/g, '/').toLowerCase();
    return normalized.endsWith('/environment.py') || normalized === 'environment.py';
}

function computeSeverity(affectedScenarios: number, affectedCasesCount: number, affectedOutlineRows: number): ImpactSeverity {
    const weight = affectedOutlineRows > 0 ? Math.max(affectedScenarios, affectedCasesCount) : affectedScenarios;
    if (weight >= 20) return 'High';
    if (weight >= 5) return 'Medium';
    return 'Low';
}

export class ImpactAnalyzer {
    private cache = new Map<string, ImpactReport>();
    private cachedVersion = -1;

    constructor(private graph: WorkspaceGraph) {}

    private ensureCacheVersion(): void {
        const version = this.graph.currentGeneration.version;
        if (this.cachedVersion !== version) {
            this.cache.clear();
            this.cachedVersion = version;
        }
    }

    private getAllOutlineRowLinesForScenario(scenario: ScenarioNode): number[] {
        const gen = this.graph.currentGeneration;
        const lines: number[] = [];
        const seen = new Set<number>();
        if (!Array.isArray(scenario.examples)) {
            return lines;
        }
        for (const exId of scenario.examples) {
            const exNode = gen.getNode(exId) as ExampleNode | undefined;
            if (exNode && exNode.type === 'Example' && Array.isArray(exNode.rowLines)) {
                for (const l of exNode.rowLines) {
                    if (!seen.has(l)) {
                        seen.add(l);
                        lines.push(l);
                    }
                }
            }
        }
        lines.sort((a, b) => a - b);
        return lines;
    }

    private findEnclosingFeatureId(nodeId: string): string | undefined {
        const gen = this.graph.currentGeneration;
        let currentId: string | undefined = nodeId;
        const visited = new Set<string>();
        while (currentId && !visited.has(currentId)) {
            visited.add(currentId);
            const node = gen.getNode(currentId);
            if (!node) return undefined;
            if (node.type === 'Feature') {
                return node.id;
            }
            currentId = (node as any).parent;
        }
        return undefined;
    }

    public calculateImpact(stepDefId: string): ImpactReport {
        this.ensureCacheVersion();
        const cached = this.cache.get(stepDefId);
        if (cached) {
            return cached;
        }

        const gen = this.graph.currentGeneration;
        const rootDef = gen.getNode(stepDefId) as StepDefNode | undefined;

        const affectedScenarios = new Map<string, ScenarioNode>();
        const affectedFeatures = new Set<string>();
        const affectedCasesMap = new Map<string, MutableCaseState>();
        const usageMap = new Map<string, StepNode>();
        const sharedStepDefMap = new Map<string, StepDefNode>();
        const unsupportedDeps = new Map<string, UnsupportedImpactDependency>();
        let isAmbiguous = false;

        const addUnsupportedDep = (dep: UnsupportedImpactDependency) => {
            const key = `${dep.kind}|${dep.uri}|${dep.line ?? -1}|${dep.message}`;
            if (!unsupportedDeps.has(key)) {
                unsupportedDeps.set(key, dep);
            }
        };

        const recordScenarioAndCases = (
            scenario: ScenarioNode,
            opts: {
                featureId?: string;
                specificOutlineRowLines?: readonly number[];
                viaBackground: boolean;
                viaSharedStep: boolean;
                isAmbiguous: boolean;
            }
        ) => {
            const featureId = opts.featureId ?? this.findEnclosingFeatureId(scenario.id);
            if (featureId) {
                affectedFeatures.add(featureId);
            }
            if (!affectedScenarios.has(scenario.id)) {
                affectedScenarios.set(scenario.id, scenario);
            }

            const outlineRowLines =
                opts.specificOutlineRowLines && opts.specificOutlineRowLines.length > 0
                    ? opts.specificOutlineRowLines
                    : this.getAllOutlineRowLinesForScenario(scenario);

            if (outlineRowLines.length > 0) {
                for (const rowLine of outlineRowLines) {
                    const caseId = `${scenario.id}#row:${rowLine}`;
                    const existing = affectedCasesMap.get(caseId);
                    if (existing) {
                        existing.viaBackground = existing.viaBackground || opts.viaBackground;
                        existing.viaSharedStep = existing.viaSharedStep || opts.viaSharedStep;
                        existing.isAmbiguous = existing.isAmbiguous || opts.isAmbiguous;
                    } else {
                        affectedCasesMap.set(caseId, {
                            id: caseId,
                            scenarioId: scenario.id,
                            featureId,
                            uri: scenario.uri,
                            line: rowLine,
                            scenarioName: scenario.name,
                            isOutlineRow: true,
                            viaBackground: opts.viaBackground,
                            viaSharedStep: opts.viaSharedStep,
                            isAmbiguous: opts.isAmbiguous
                        });
                    }
                }
                return;
            }

            const existing = affectedCasesMap.get(scenario.id);
            if (existing) {
                existing.viaBackground = existing.viaBackground || opts.viaBackground;
                existing.viaSharedStep = existing.viaSharedStep || opts.viaSharedStep;
                existing.isAmbiguous = existing.isAmbiguous || opts.isAmbiguous;
            } else {
                affectedCasesMap.set(scenario.id, {
                    id: scenario.id,
                    scenarioId: scenario.id,
                    featureId,
                    uri: scenario.uri,
                    line: scenario.line,
                    scenarioName: scenario.name,
                    isOutlineRow: false,
                    viaBackground: opts.viaBackground,
                    viaSharedStep: opts.viaSharedStep,
                    isAmbiguous: opts.isAmbiguous
                });
            }
        };

        const addScenariosUnder = (
            parentId: string,
            opts: { viaBackground: boolean; viaSharedStep: boolean; isAmbiguous: boolean },
            visitedContainers = new Set<string>()
        ) => {
            if (visitedContainers.has(parentId)) return;
            visitedContainers.add(parentId);
            const pNode = gen.getNode(parentId);
            if (!pNode) return;
            if (pNode.type === 'Feature') {
                affectedFeatures.add(pNode.id);
            }
            if (pNode.type === 'Feature' || pNode.type === 'Rule') {
                const container = pNode as FeatureNode | RuleNode;
                const featureId = pNode.type === 'Feature' ? pNode.id : this.findEnclosingFeatureId(pNode.id);
                for (const childId of container.children || []) {
                    const childNode = gen.getNode(childId);
                    if (!childNode) continue;
                    if (childNode.type === 'Scenario') {
                        recordScenarioAndCases(childNode as ScenarioNode, {
                            featureId,
                            viaBackground: opts.viaBackground,
                            viaSharedStep: opts.viaSharedStep,
                            isAmbiguous: opts.isAmbiguous
                        });
                    } else if (childNode.type === 'Rule') {
                        addScenariosUnder(childNode.id, opts, visitedContainers);
                    }
                }
            }
        };

        if (!rootDef) {
            addUnsupportedDep({
                kind: 'missing_or_deleted_file',
                uri: stepDefId,
                message: 'Step definition is not present in the workspace graph (file may have been deleted or excluded).'
            });
        } else {
            if (rootDef.evaluable === false) {
                const diagnosis = describeUnsupportedMatcher(rootDef);
                addUnsupportedDep({
                    kind: 'unsupported_step_definition',
                    uri: rootDef.uri,
                    line: rootDef.line + 1,
                    message: `${diagnosis.shortLabel}: ${diagnosis.explanation}`
                });
            } else if (rootDef.opaqueCustomTypes && rootDef.opaqueCustomTypes.length > 0) {
                const diagnosis = describeUnsupportedMatcher(rootDef);
                addUnsupportedDep({
                    kind: 'opaque_custom_type',
                    uri: rootDef.uri,
                    line: rootDef.line + 1,
                    message: `${diagnosis.shortLabel}: ${diagnosis.explanation}`
                });
            }
        }

        // Cycle-safe BFS across direct usages and transitive shared steps (context.execute_steps)
        const queue: Array<{ defId: string; viaSharedStep: boolean }> = [{ defId: stepDefId, viaSharedStep: false }];
        const visitedDefs = new Set<string>([stepDefId]);

        while (queue.length > 0) {
            const current = queue.shift()!;
            const defUsages = gen.getUsages(current.defId);

            for (const usage of defUsages) {
                if (!usageMap.has(usage.id)) {
                    usageMap.set(usage.id, usage);
                }

                const usageAmbiguous =
                    Boolean(usage.ambiguousCandidates && usage.ambiguousCandidates.length > 1) ||
                    usage.resolutionStatus === 'ambiguous';
                if (usageAmbiguous) {
                    isAmbiguous = true;
                    addUnsupportedDep({
                        kind: 'ambiguous_match',
                        uri: usage.uri,
                        line: usage.line,
                        message: `Step "${usage.text}" matches multiple definitions; runtime winner depends on Behave load order.`
                    });
                }

                if (usage.outlineExpansion?.isIncomplete) {
                    addUnsupportedDep({
                        kind: 'bounded_outline_expansion',
                        uri: usage.uri,
                        line: usage.line,
                        message: `Scenario Outline expansion was bounded (${usage.outlineExpansion.evaluatedRowCount}/${usage.outlineExpansion.totalRowCount} rows evaluated); additional rows may be affected.`
                    });
                }

                const specificRows = usage.outlineRowLinesByDef?.[current.defId];
                let currentId: string | undefined = usage.parent;
                const visitedParents = new Set<string>();

                while (currentId && !visitedParents.has(currentId)) {
                    visitedParents.add(currentId);
                    const node = gen.getNode(currentId);
                    if (!node) {
                        break;
                    }
                    if (node.type === 'StepDefinition') {
                        const callerDef = node as StepDefNode;
                        if (!visitedDefs.has(callerDef.id)) {
                            visitedDefs.add(callerDef.id);
                            sharedStepDefMap.set(callerDef.id, callerDef);
                            queue.push({ defId: callerDef.id, viaSharedStep: true });
                            if (callerDef.evaluable === false) {
                                const diagnosis = describeUnsupportedMatcher(callerDef);
                                addUnsupportedDep({
                                    kind: 'unsupported_step_definition',
                                    uri: callerDef.uri,
                                    line: callerDef.line + 1,
                                    message: `Transitive caller step uses ${diagnosis.shortLabel}: ${diagnosis.explanation}`
                                });
                            }
                        }
                        break;
                    }
                    if (node.type === 'PythonFile') {
                        addUnsupportedDep({
                            kind: 'untracked_python_caller',
                            uri: usage.uri,
                            line: usage.line,
                            message: `Step "${usage.text}" is invoked via context.execute_steps() outside a @step decorator; indirect Python callers cannot be statically traced.`
                        });
                        break;
                    }
                    if (node.type === 'Scenario') {
                        recordScenarioAndCases(node as ScenarioNode, {
                            specificOutlineRowLines: specificRows,
                            viaBackground: false,
                            viaSharedStep: current.viaSharedStep,
                            isAmbiguous: usageAmbiguous
                        });
                    } else if (node.type === 'Background') {
                        const bgNode = node as BackgroundNode;
                        addScenariosUnder(bgNode.parent, {
                            viaBackground: true,
                            viaSharedStep: current.viaSharedStep,
                            isAmbiguous: usageAmbiguous
                        });
                    } else if (node.type === 'Feature') {
                        affectedFeatures.add(node.id);
                    }
                    currentId = (node as any).parent;
                }
            }
        }

        const scenarios = Array.from(affectedScenarios.values());
        const affectedCases: ImpactedCase[] = Array.from(affectedCasesMap.values());
        const affectedOutlineRows = affectedCases.filter(c => c.isOutlineRow).length;
        const numScenarios = scenarios.length;
        const unsupportedList = Array.from(unsupportedDeps.values());
        const isIncomplete = unsupportedList.some(d => d.kind !== 'ambiguous_match');

        const report: ImpactReport = {
            affectedFeatures: affectedFeatures.size,
            affectedScenarios: numScenarios,
            affectedOutlineRows,
            severity: computeSeverity(numScenarios, affectedCases.length, affectedOutlineRows),
            scenarios,
            affectedCases,
            usages: Array.from(usageMap.values()),
            sharedStepDefs: Array.from(sharedStepDefMap.values()),
            isAmbiguous,
            unsupportedDependencies: unsupportedList,
            isIncomplete
        };

        this.cache.set(stepDefId, report);
        return report;
    }

    /**
     * Maps one or more changed/deleted workspace files (`.py` step definitions, `.feature` files,
     * or `environment.py`) to a deduplicated ImpactReport covering direct and transitive callers,
     * Feature/Rule Backgrounds, Rules, relevant Scenario Outline rows, and explicit unsupported
     * or incomplete dependencies.
     */
    public calculateFileImpact(
        changedUris: vscode.Uri | string | ReadonlyArray<vscode.Uri | string>
    ): ImpactReport {
        this.ensureCacheVersion();
        const gen = this.graph.currentGeneration;
        const rawList = Array.isArray(changedUris) ? changedUris : [changedUris];
        const canonicalUris = Array.from(
            new Set(rawList.map(u => ResourceIdentity.getCanonicalUriString(u)).filter(Boolean))
        );

        const affectedFeatures = new Set<string>();
        const affectedScenarios = new Map<string, ScenarioNode>();
        const affectedCasesMap = new Map<string, MutableCaseState>();
        const usageMap = new Map<string, StepNode>();
        const sharedStepDefMap = new Map<string, StepDefNode>();
        const unsupportedDeps = new Map<string, UnsupportedImpactDependency>();
        let isAmbiguous = false;

        const addUnsupportedDep = (dep: UnsupportedImpactDependency) => {
            const key = `${dep.kind}|${dep.uri}|${dep.line ?? -1}|${dep.message}`;
            if (!unsupportedDeps.has(key)) {
                unsupportedDeps.set(key, dep);
            }
        };

        const mergeCase = (c: ImpactedCase) => {
            const existing = affectedCasesMap.get(c.id);
            if (existing) {
                existing.viaBackground = existing.viaBackground || c.viaBackground;
                existing.viaSharedStep = existing.viaSharedStep || c.viaSharedStep;
                existing.isAmbiguous = existing.isAmbiguous || c.isAmbiguous;
            } else {
                affectedCasesMap.set(c.id, { ...c });
            }
        };

        for (const uriStr of canonicalUris) {
            const parseErrors = gen.parseErrors.get(uriStr);
            if (parseErrors && parseErrors.length > 0) {
                addUnsupportedDep({
                    kind: 'parse_error',
                    uri: uriStr,
                    message: `File has ${parseErrors.length} Gherkin parse error(s); impact analysis for this file may be incomplete.`
                });
            }

            if (isEnvironmentUri(uriStr)) {
                addUnsupportedDep({
                    kind: 'environment_hooks',
                    uri: uriStr,
                    message: 'Behave environment.py hooks/fixtures can dynamically affect any scenario at runtime; static step-graph analysis cannot bound their exact blast radius.'
                });
                continue;
            }

            const nodeIds = gen.uriToNodes.get(uriStr);
            if (!nodeIds || nodeIds.size === 0) {
                if (!parseErrors || parseErrors.length === 0) {
                    addUnsupportedDep({
                        kind: 'missing_or_deleted_file',
                        uri: uriStr,
                        message: 'Changed file is not indexed in the workspace graph (it may have been deleted, excluded by globs, or contain no Gherkin/step definitions).'
                    });
                }
                continue;
            }

            for (const id of nodeIds) {
                const node = gen.getNode(id);
                if (!node) continue;

                if (node.type === 'StepDefinition') {
                    const subReport = this.calculateImpact(node.id);
                    if (subReport.isAmbiguous) {
                        isAmbiguous = true;
                    }
                    for (const sc of subReport.scenarios) {
                        affectedScenarios.set(sc.id, sc);
                        const fid = this.findEnclosingFeatureId(sc.id);
                        if (fid) affectedFeatures.add(fid);
                    }
                    for (const c of subReport.affectedCases) {
                        mergeCase(c);
                        if (c.featureId) affectedFeatures.add(c.featureId);
                    }
                    for (const u of subReport.usages) {
                        usageMap.set(u.id, u);
                    }
                    for (const sd of subReport.sharedStepDefs) {
                        sharedStepDefMap.set(sd.id, sd);
                    }
                    for (const dep of subReport.unsupportedDependencies) {
                        addUnsupportedDep(dep);
                    }
                } else if (node.type === 'Feature') {
                    affectedFeatures.add(node.id);
                } else if (node.type === 'Scenario') {
                    const sc = node as ScenarioNode;
                    const featureId = this.findEnclosingFeatureId(sc.id);
                    if (featureId) affectedFeatures.add(featureId);
                    affectedScenarios.set(sc.id, sc);

                    const rowLines = this.getAllOutlineRowLinesForScenario(sc);
                    if (rowLines.length > 0) {
                        for (const rowLine of rowLines) {
                            mergeCase({
                                id: `${sc.id}#row:${rowLine}`,
                                scenarioId: sc.id,
                                featureId,
                                uri: sc.uri,
                                line: rowLine,
                                scenarioName: sc.name,
                                isOutlineRow: true,
                                viaBackground: false,
                                viaSharedStep: false,
                                isAmbiguous: false
                            });
                        }
                    } else {
                        mergeCase({
                            id: sc.id,
                            scenarioId: sc.id,
                            featureId,
                            uri: sc.uri,
                            line: sc.line,
                            scenarioName: sc.name,
                            isOutlineRow: false,
                            viaBackground: false,
                            viaSharedStep: false,
                            isAmbiguous: false
                        });
                    }
                } else if (node.type === 'Step') {
                    const step = node as StepNode;
                    if (step.parent === uriStr && gen.getNode(step.parent)?.type === 'PythonFile') {
                        addUnsupportedDep({
                            kind: 'untracked_python_caller',
                            uri: step.uri,
                            line: step.line,
                            message: `Top-level context.execute_steps() call ("${step.text}") cannot be traced to specific scenarios statically.`
                        });
                    }
                    if (step.outlineExpansion?.isIncomplete) {
                        addUnsupportedDep({
                            kind: 'bounded_outline_expansion',
                            uri: step.uri,
                            line: step.line,
                            message: `Scenario Outline expansion was bounded (${step.outlineExpansion.evaluatedRowCount}/${step.outlineExpansion.totalRowCount} rows evaluated).`
                        });
                    }
                    if (step.resolutionStatus === 'ambiguous') {
                        isAmbiguous = true;
                        addUnsupportedDep({
                            kind: 'ambiguous_match',
                            uri: step.uri,
                            line: step.line,
                            message: `Step "${step.text}" has an ambiguous match.`
                        });
                    } else if (step.resolutionStatus === 'unsupported') {
                        addUnsupportedDep({
                            kind: 'unsupported_step_definition',
                            uri: step.uri,
                            line: step.line,
                            message: `Step "${step.text}" depends on an unsupported or non-evaluable step matcher in scope.`
                        });
                    }
                }
            }
        }

        const scenarios = Array.from(affectedScenarios.values());
        const affectedCases: ImpactedCase[] = Array.from(affectedCasesMap.values());
        const affectedOutlineRows = affectedCases.filter(c => c.isOutlineRow).length;
        const numScenarios = scenarios.length;
        const unsupportedList = Array.from(unsupportedDeps.values());
        const isIncomplete = unsupportedList.some(d => d.kind !== 'ambiguous_match');

        return {
            affectedFeatures: affectedFeatures.size,
            affectedScenarios: numScenarios,
            affectedOutlineRows,
            severity: computeSeverity(numScenarios, affectedCases.length, affectedOutlineRows),
            scenarios,
            affectedCases,
            usages: Array.from(usageMap.values()),
            sharedStepDefs: Array.from(sharedStepDefMap.values()),
            isAmbiguous,
            unsupportedDependencies: unsupportedList,
            isIncomplete,
            staticCompleteness: isIncomplete ? 'partial' : 'complete'
        };
    }

    /**
     * Framework-aware impact analysis routing changed `.feature`, `.py`, and
     * `conftest.py` files through the same ownership & confidence service used
     * by editor intelligence, Health Dashboard, and CLI:
     * - Behave-owned files use the existing `WorkspaceGraph` traversal unchanged.
     * - `pytest-bdd`-owned files use the static binding graph, visibility/shadowing
     *   index, and fixture dependency graph (`analyzePytestBddFileImpact`).
     * - Ambiguous-owned files emit an explicit `ambiguous_framework_ownership`
     *   uncertainty instead of guessing.
     */
    public async calculateFileImpactWithFrameworks(
        changedUris: vscode.Uri | string | ReadonlyArray<vscode.Uri | string>,
        pytestBddEditor?: PytestBddRoutingProvider,
        options?: { readonly changedFixtureNames?: readonly string[] }
    ): Promise<ImpactReport> {
        if (!pytestBddEditor) {
            return this.calculateFileImpact(changedUris);
        }

        const rawList = Array.isArray(changedUris) ? changedUris : [changedUris];
        const normalizedUris: vscode.Uri[] = [];
        const seenCanon = new Set<string>();
        for (const raw of rawList) {
            const uri = typeof raw === 'string' ? vscode.Uri.parse(raw) : raw;
            const canon = ResourceIdentity.getCanonicalUriString(uri);
            if (!canon || seenCanon.has(canon)) {
                continue;
            }
            seenCanon.add(canon);
            normalizedUris.push(uri);
        }

        const behaveUris: vscode.Uri[] = [];
        const pytestGroups = new Map<
            string,
            { snapshot: PytestBddStaticSnapshotLike; uris: string[] }
        >();
        const ambiguousDeps: UnsupportedImpactDependency[] = [];

        for (const uri of normalizedUris) {
            const routing = await pytestBddEditor.resolveRoutingForUri(uri);
            if (routing.decision === 'pytest-bdd') {
                const rootKey = routing.snapshot.projectRootCanonicalUri;
                let group = pytestGroups.get(rootKey);
                if (!group) {
                    group = { snapshot: routing.snapshot, uris: [] };
                    pytestGroups.set(rootKey, group);
                }
                group.uris.push(ResourceIdentity.getCanonicalUriString(uri));
            } else if (routing.decision === 'ambiguous') {
                ambiguousDeps.push({
                    kind: 'ambiguous_framework_ownership',
                    uri: ResourceIdentity.getCanonicalUriString(uri),
                    message:
                        routing.remediation ||
                        'Framework ownership is ambiguous between Behave and pytest-bdd; impact analysis is incomplete.'
                });
            } else {
                behaveUris.push(uri);
            }
        }

        const baseReport: ImpactReport =
            behaveUris.length > 0
                ? this.calculateFileImpact(behaveUris)
                : {
                      affectedFeatures: 0,
                      affectedScenarios: 0,
                      affectedOutlineRows: 0,
                      severity: 'Low',
                      scenarios: [],
                      affectedCases: [],
                      usages: [],
                      sharedStepDefs: [],
                      isAmbiguous: false,
                      unsupportedDependencies: [],
                      isIncomplete: false,
                      staticCompleteness: 'complete'
                  };

        const affectedFeatureIds = new Set<string>();
        const scenariosById = new Map<string, ScenarioNode>();
        const casesById = new Map<string, MutableCaseState>();
        const unsupportedByKey = new Map<string, UnsupportedImpactDependency>();
        const affectedFixtures = new Set<string>();
        let isAmbiguous = baseReport.isAmbiguous;

        const addUnsupported = (dep: UnsupportedImpactDependency) => {
            const key = `${dep.kind}|${dep.uri}|${dep.line ?? -1}|${dep.message}`;
            if (!unsupportedByKey.has(key)) {
                unsupportedByKey.set(key, dep);
            }
        };

        for (const sc of baseReport.scenarios) {
            scenariosById.set(sc.id, sc);
            const fid = this.findEnclosingFeatureId(sc.id);
            if (fid) {
                affectedFeatureIds.add(fid);
            }
        }
        for (const c of baseReport.affectedCases) {
            casesById.set(c.id, { ...c });
            if (c.featureId) {
                affectedFeatureIds.add(c.featureId);
            }
        }
        for (const dep of baseReport.unsupportedDependencies) {
            addUnsupported(dep);
        }
        for (const dep of ambiguousDeps) {
            addUnsupported(dep);
        }

        for (const { snapshot, uris } of pytestGroups.values()) {
            const analyzedFeatures: PytestBddAnalyzedFeatureInput[] = [];
            for (const [featCanon, doc] of snapshot.featureAstByCanonicalUri.entries()) {
                const extracted = extractAnalyzedFeatureFromGherkinDocument(featCanon, doc);
                if (extracted) {
                    analyzedFeatures.push(extracted);
                }
            }

            const ptResult = analyzePytestBddFileImpact(
                {
                    projectRootCanonicalUri: snapshot.projectRootCanonicalUri,
                    bindingGraph: snapshot.bindingGraph,
                    visibilityIndex: snapshot.visibilityIndex,
                    fixtureIndex: snapshot.fixtureIndex,
                    features: analyzedFeatures
                },
                uris,
                options?.changedFixtureNames
            );

            if (ptResult.isAmbiguous) {
                isAmbiguous = true;
            }
            for (const fUri of ptResult.affectedFeatureUris) {
                affectedFeatureIds.add(fUri);
            }
            for (const fx of ptResult.affectedFixtures) {
                affectedFixtures.add(fx);
            }
            for (const dep of ptResult.unsupportedDependencies) {
                addUnsupported({
                    kind: dep.kind,
                    uri: dep.uri,
                    ...(dep.line !== undefined ? { line: dep.line } : {}),
                    message: dep.message
                });
            }
            for (const c of ptResult.affectedCases) {
                const existing = casesById.get(c.id);
                if (existing) {
                    existing.viaBackground = existing.viaBackground || c.viaBackground;
                    existing.viaSharedStep = existing.viaSharedStep || c.viaSharedStep;
                    existing.viaFixture = Boolean(existing.viaFixture || c.viaFixture);
                    existing.isAmbiguous = existing.isAmbiguous || c.isAmbiguous;
                } else {
                    casesById.set(c.id, {
                        id: c.id,
                        scenarioId: c.scenarioId,
                        featureId: c.featureId,
                        uri: c.uri,
                        line: c.line,
                        scenarioName: c.scenarioName,
                        isOutlineRow: c.isOutlineRow,
                        viaBackground: c.viaBackground,
                        viaSharedStep: c.viaSharedStep,
                        viaFixture: c.viaFixture,
                        isAmbiguous: c.isAmbiguous
                    });
                }
                if (!scenariosById.has(c.scenarioId)) {
                    scenariosById.set(c.scenarioId, {
                        id: c.scenarioId,
                        type: 'Scenario',
                        uri: c.uri,
                        line: c.line,
                        name: c.scenarioName,
                        parent: c.featureId,
                        steps: [],
                        tags: [],
                        examples: []
                    });
                }
            }
        }

        const mergedScenarios = Array.from(scenariosById.values());
        const mergedCases: ImpactedCase[] = Array.from(casesById.values());
        const affectedOutlineRows = mergedCases.filter(c => c.isOutlineRow).length;
        const unsupportedList = Array.from(unsupportedByKey.values());
        const isIncomplete = unsupportedList.some(d => d.kind !== 'ambiguous_match');

        return {
            affectedFeatures: affectedFeatureIds.size,
            affectedScenarios: mergedScenarios.length,
            affectedOutlineRows,
            severity: computeSeverity(mergedScenarios.length, mergedCases.length, affectedOutlineRows),
            scenarios: mergedScenarios,
            affectedCases: mergedCases,
            usages: baseReport.usages,
            sharedStepDefs: baseReport.sharedStepDefs,
            isAmbiguous,
            unsupportedDependencies: unsupportedList,
            isIncomplete,
            ...(affectedFixtures.size > 0
                ? { affectedFixtures: Object.freeze(Array.from(affectedFixtures).sort()) }
                : {}),
            staticCompleteness: isIncomplete ? 'partial' : 'complete'
        };
    }
}
