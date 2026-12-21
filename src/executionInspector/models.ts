/**
 * Backwards-compatible barrel re-exporting pure Execution Inspector domain models
 * (`./core`) and pure deterministic analytics services (`./analytics`).
 *
 * Consumers may import either from `./models` or directly from `./core` / `./analytics`
 * without duplicating any types or analytics logic.
 */
export * from './core';
export * from './analytics';
export * from './vocabulary';
