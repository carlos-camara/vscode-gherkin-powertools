import { ExecutionAdapterRegistry } from './adapter';
import { createBehaveExecutionAdapter } from './behaveAdapter';

/**
 * Creates the default `ExecutionAdapterRegistry` backed by the built-in
 * `BehaveExecutionAdapter`. Kept separate from `GherkinTestController` so
 * the controller never depends directly on Behave-specific implementations.
 */
export function createDefaultExecutionAdapterRegistry(): ExecutionAdapterRegistry {
    return new ExecutionAdapterRegistry(createBehaveExecutionAdapter());
}
