/**
 * Pure, deterministic Test Explorer target planner.
 *
 * Isolates tree expansion, deduplication, `#error:` parent resolution, empty
 * Scenario Outline filtering, and `exclude` decomposition from VS Code's
 * execution lifecycle (trust checks, recollection, reservations, cancellation,
 * and `TestRun` creation/finalization).
 *
 * Structurally compatible with `vscode.TestItem` without importing `vscode` or
 * constructing a second tree.
 */

export type TestTargetKind =
    | 'Feature'
    | 'Rule'
    | 'Scenario'
    | 'Scenario Outline'
    | 'Examples'
    | 'Example';

export interface TestTargetChildCollection<TNode> {
    forEach(callback: (item: TNode) => void): void;
}

export interface TestTargetNode<TNode extends TestTargetNode<TNode>> {
    readonly id: string;
    readonly description?: string;
    readonly parent?: TNode;
    readonly children: TestTargetChildCollection<TNode>;
}

export interface ExecutionTargetPlanInput<TNode extends TestTargetNode<TNode>> {
    /** Explicit targets from `TestRunRequest.include`, or `undefined` to plan all root items. */
    readonly include?: readonly TNode[];
    /** All top-level items in the test tree (used when `include` is `undefined`). */
    readonly allRootItems: TestTargetChildCollection<TNode> | readonly TNode[];
    /** Optional excluded targets from `TestRunRequest.exclude`. */
    readonly exclude?: readonly TNode[];
}

export interface ExecutionTargetPlan<TNode extends TestTargetNode<TNode>> {
    /** Resolved include roots before expansion, deduplication, and exclusion. */
    readonly includeRoots: readonly TNode[];
    /** Explicit excluded node IDs derived from `input.exclude`. */
    readonly excludedIds: ReadonlySet<string>;
    /** Ordered, deduplicated execution targets honoring exclusions and container decomposition. */
    readonly executionItems: readonly TNode[];
}

export function isTestTargetKind(
    item: { readonly description?: string } | undefined,
    kind: TestTargetKind
): boolean {
    const desc = item?.description;
    if (!desc) {
        return false;
    }
    return desc === kind || desc.startsWith(`${kind} ·`);
}

export function isErrorTestTarget(item: { readonly id: string }): boolean {
    return item.id.includes('#error:');
}

/**
 * Returns `true` when `node` is an executable leaf test case (a concrete
 * `Scenario` or `Scenario Outline` `Example` row) rather than a container or
 * synthetic `#error:` diagnostic node.
 */
export function isExecutableLeafTestTarget<TNode extends TestTargetNode<TNode>>(
    node: TNode
): boolean {
    if (isErrorTestTarget(node) || !node.id.includes('#scenario:')) {
        return false;
    }
    if (
        isTestTargetKind(node, 'Scenario Outline') ||
        isTestTargetKind(node, 'Examples') ||
        isTestTargetKind(node, 'Feature') ||
        isTestTargetKind(node, 'Rule')
    ) {
        return false;
    }
    let hasRealChild = false;
    node.children.forEach(child => {
        if (!isErrorTestTarget(child)) {
            hasRealChild = true;
        }
    });
    return !hasRealChild;
}

/**
 * Walks `roots` depth-first and collects deduplicated executable leaf targets
 * (concrete scenarios and `Scenario Outline` example rows), ignoring synthetic
 * `#error:` children and empty `Scenario Outline` containers.
 */
export function collectExecutableLeafTargets<TNode extends TestTargetNode<TNode>>(
    roots: readonly TNode[]
): TNode[] {
    const result: TNode[] = [];
    const seen = new Set<string>();

    const visit = (node: TNode): void => {
        if (isErrorTestTarget(node)) {
            return;
        }
        const realChildren: TNode[] = [];
        node.children.forEach(child => {
            if (!isErrorTestTarget(child)) {
                realChildren.push(child);
            }
        });

        if (realChildren.length === 0) {
            if (
                node.id.includes('#scenario:') &&
                !isTestTargetKind(node, 'Scenario Outline') &&
                !seen.has(node.id)
            ) {
                seen.add(node.id);
                result.push(node);
            }
            return;
        }
        for (const child of realChildren) {
            visit(child);
        }
    };

    for (const root of roots) {
        visit(root);
    }
    return result;
}

/**
 * Resolves exact execution targets from an include/exclude selection against
 * the existing test tree without copying nodes or mutating tree state.
 *
 * Guarantees:
 * - Honors `exclude` strictly by decomposing partially-excluded containers into
 *   exact non-excluded subtrees/leaves so excluded tests never execute and scope
 *   is never broadened.
 * - Always decomposes `#examples:` tables into their non-excluded example rows.
 * - Drops `Scenario Outline` containers that have zero executable example rows.
 * - Reruns a selected `#error:` child by targeting its parent node unless the
 *   error node itself is excluded or detached.
 * - Preserves deterministic first-seen order while deduplicating repeated IDs.
 */
export function planExecutionTargets<TNode extends TestTargetNode<TNode>>(
    input: ExecutionTargetPlanInput<TNode>
): ExecutionTargetPlan<TNode> {
    const includeRoots: TNode[] = [];
    if (input.include !== undefined) {
        for (const item of input.include) {
            includeRoots.push(item);
        }
    } else {
        input.allRootItems.forEach(item => {
            includeRoots.push(item);
        });
    }

    const excludedIds = new Set<string>();
    if (input.exclude) {
        for (const item of input.exclude) {
            excludedIds.add(item.id);
        }
    }

    const excludedDescendantCache = new Map<string, boolean>();
    const hasExcludedDescendant = (node: TNode): boolean => {
        if (excludedIds.size === 0) {
            return false;
        }
        const cached = excludedDescendantCache.get(node.id);
        if (cached !== undefined) {
            return cached;
        }
        if (excludedIds.has(node.id)) {
            excludedDescendantCache.set(node.id, true);
            return true;
        }
        let found = false;
        node.children.forEach(child => {
            if (!found && !isErrorTestTarget(child) && hasExcludedDescendant(child)) {
                found = true;
            }
        });
        excludedDescendantCache.set(node.id, found);
        return found;
    };

    const executionItems: TNode[] = [];
    const seenExecutionIds = new Set<string>();

    const collectExecutionTargets = (node: TNode): void => {
        if (isErrorTestTarget(node) || excludedIds.has(node.id)) {
            return;
        }
        const realChildren: TNode[] = [];
        node.children.forEach(child => {
            if (!isErrorTestTarget(child)) {
                realChildren.push(child);
            }
        });

        if (node.id.includes('#examples:')) {
            for (const child of realChildren) {
                collectExecutionTargets(child);
            }
            return;
        }

        if (isTestTargetKind(node, 'Scenario Outline')) {
            const outlineLeaves = collectExecutableLeafTargets([node]);
            if (outlineLeaves.length === 0) {
                return;
            }
        }

        if (realChildren.length > 0 && hasExcludedDescendant(node)) {
            for (const child of realChildren) {
                collectExecutionTargets(child);
            }
            return;
        }

        if (!seenExecutionIds.has(node.id)) {
            seenExecutionIds.add(node.id);
            executionItems.push(node);
        }
    };

    for (const root of includeRoots) {
        if (isErrorTestTarget(root)) {
            if (!excludedIds.has(root.id) && root.parent) {
                collectExecutionTargets(root.parent);
            }
            continue;
        }
        collectExecutionTargets(root);
    }

    return {
        includeRoots,
        excludedIds,
        executionItems
    };
}
