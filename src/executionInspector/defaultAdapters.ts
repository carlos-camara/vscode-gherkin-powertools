import { ExecutionAdapterRegistry } from './adapter';
import {
    createBehaveExecutionAdapter,
    createBehaveFrameworkAdapter
} from './behaveAdapter';
import { FrameworkRegistry } from '../frameworks/registry';
import {
    PytestBddStaticDetectionOptions,
    createPytestBddFrameworkAdapter
} from '../frameworks/pytestBddDetection';

/**
 * Creates the default `ExecutionAdapterRegistry` backed by the built-in
 * `BehaveExecutionAdapter`. Kept separate from `GherkinTestController` so
 * the controller never depends directly on Behave-specific implementations.
 */
export function createDefaultExecutionAdapterRegistry(): ExecutionAdapterRegistry {
    return new ExecutionAdapterRegistry(createBehaveExecutionAdapter());
}

/**
 * Creates the default `FrameworkRegistry` seeded with the built-in Behave
 * framework adapter, ready for additional adapters (such as `pytest-bdd`) to
 * register without modifying UI components or duplicating controllers/stores.
 */
export function createDefaultFrameworkRegistry(
    executionRegistry?: ExecutionAdapterRegistry
): FrameworkRegistry {
    const behaveExecution = executionRegistry?.resolveByFrameworkKey('behave') ?? createBehaveExecutionAdapter();
    return new FrameworkRegistry(
        createBehaveFrameworkAdapter(behaveExecution),
        [],
        executionRegistry
    );
}

/**
 * Creates a multi-framework `FrameworkRegistry` seeded with both the built-in
 * Behave adapter and the static-detection `pytest-bdd` adapter so mixed and
 * ambiguous workspaces resolve ownership deterministically without executing code.
 */
export function createMultiFrameworkRegistry(
    executionRegistry?: ExecutionAdapterRegistry,
    pytestBddOptions?: PytestBddStaticDetectionOptions
): FrameworkRegistry {
    const behaveExecution = executionRegistry?.resolveByFrameworkKey('behave') ?? createBehaveExecutionAdapter();
    return new FrameworkRegistry(
        createBehaveFrameworkAdapter(behaveExecution),
        [createPytestBddFrameworkAdapter(pytestBddOptions)],
        executionRegistry
    );
}
