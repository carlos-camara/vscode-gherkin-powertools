# Verified v1.8.9 Baseline Snapshot

This document captures the verified `v1.8.9` release baseline and the `release/1.9.0` starting point prior to introducing multi-framework (`pytest-bdd`) support.
All values below were measured directly from the repository and local environment on **2026-12-25** without modifying production extension code.

> Matching semantic version strings in `package.json` never prove commit identity; always compare exact Git commit SHAs and merge-base ancestry.

---

## 1. Git Reference Snapshot

Captured after `git fetch origin --tags`:

| Reference | Resolved Commit SHA | Notes |
|---|---|---|
| `origin/main` | `686c86d0a1b32b294f86bcea91dff7d95c42f1d9` | Published `v1.8.9` release commit |
| Tag `v1.8.9` (`v1.8.9^{commit}`) | `686c86d0a1b32b294f86bcea91dff7d95c42f1d9` | Matches `origin/main` exactly |
| `origin/release/1.9.0` | `b173dfb69315c3484d843bfe1145fe92e61cc2f3` | 10 commits ahead of `origin/main` (CI/CLI/DX prep + atomic `WorkspaceGraph` rebuilds) |
| `merge-base(origin/main, origin/release/1.9.0)` | `686c86d0a1b32b294f86bcea91dff7d95c42f1d9` | Clean fast-forward lineage from `v1.8.9` |

- **Tracked working tree state before baseline capture:** clean (0 modified tracked files).
- **Untracked local artifacts observed:** `assets/__pycache__/` (local Python bytecode cache from running the bundled Behave formatter; never staged or packaged).

---

## 2. Installed Toolchain & Supported Runtime Matrix

### Measured Local Environment (`win32/x64`)

| Tool / Runtime | Measured Version | Availability |
|---|---|---|
| Node.js | `v26.14.0` | Installed |
| npm | `11.21.3` | Installed |
| Git | `2.56.1.windows.2` | Installed |
| VS Code CLI | `1.151.1` (`5333c1dd678257d8b3d71cbd683e0923ad2d3d0d`) | Installed |
| Python | `3.13.17` | Installed |
| `behave` | `1.3.3` | Installed |
| `pytest` | `9.2.0` | Installed |
| `pytest-bdd` | Not installed | Unavailable locally (must be provisioned before live `pytest-bdd` fixture runs) |

### Declared Product Support Matrix

- **VS Code Engine (`package.json`):** `^1.93.0` (verified in CI on both minimum `1.93.0` and current stable `1.151.1`).
- **Extension Host Bundle:** `dist/extension.js` targeting `node20`.
- **Standalone CLI (`@carlos-camara/gherkin-pt`):** `dist/cli.js` targeting `node18` (`engines.node >= 18.0.0`, zero runtime npm dependencies).
- **Built-In Execution Runner:** Python Behave (`behave 1.3.3` verified locally; `pytest-bdd` not yet implemented).

---

## 3. Package Manifest & Script Inventory

From `package.json` on `release/1.9.0`:

- **Package Name & Version:** `vscode-gherkin-powertools` (`1.9.0` on `release/1.9.0`; `1.8.9` on `origin/main`).
- **Activation Events:** `["onLanguage:feature"]`.
- **Contributed Surface:** `35` commands, `26` configuration properties, `3` walkthroughs, `1` Activity Bar container (`gherkinExecution`) with `3` views.
- **Runtime Dependencies (`4`):** `@cucumber/gherkin` (`^42.0.1`), `@cucumber/messages` (`^34.2.1`), `commander` (`^15.1.0`), `fast-glob` (`^3.3.3`).
- **Dev Dependencies (`15`):** `@vscode/test-cli`, `@vscode/test-electron`, `@vscode/vsce`, `c8`, `chart.js`, `esbuild`, `mocha`, `mocha-junit-reporter`, `mocha-multi-reporters`, `sinon`, `typescript`, and type packages.
- **npm Scripts (`38` total):**
  - **Build & Compile:** `compile`, `typecheck`, `lint`, `watch`, `esbuild`, `esbuild-watch`, `build:cli`, `vscode:prepublish`.
  - **Test & Coverage:** `pretest`, `test`, `test:analytics`, `test:e2e`, `test:stable`, `test:stress`, `coverage`, `postcoverage`.
  - **Benchmarks:** `bench:execution`, `bench:workspace`, `bench:activation`, `bench:memory`.
  - **Policy & Release Gates:** `check:config`, `check:security`, `check:deps`, `check:deps:offline`, `check:workflows`, `check:test-quality`, `check:release-gate`, `check:reproducible-build`, `check:ci-reliability`, `check:media`, `check:marketplace`, `check:release-notes`, `check:recovery`.
  - **Packaging & Release Candidate:** `verify:reproducible-build`, `verify:vsix`, `build:rc`, `smoke:rc`, `verify:rc`.

---

## 4. Baseline Prerequisite Gates & Measured Command Results

All baseline prerequisite quality gates were executed directly against the repository:

| Check | Command | Exit Code | Measured Outcome |
|---|---|---|---|
| Test coverage & quality audit | `npm run check:test-quality` | `0` | `163` suite files, `1245` tests, `8680` assertions, `1` allowlisted opt-in skip |
| Release quality gate policy | `npm run check:release-gate` | `0` | `READY (policy mode)` against `.github/workflows/release.yml` |
| Clean & reproducible build policy | `npm run check:reproducible-build` | `0` | `POLICY PASS` — lockfile v3 (`370` locked entries) and compiled bundles verified |
| CI reliability audit | `npm run check:ci-reliability` | `0` | All `8` GitHub Actions workflows passed |
| Workflow supply-chain policy | `npm run check:workflows` | `0` | All `9` workflows and composite actions passed |
| Config schema sync | `npm run check:config` | `0` | `PASSED` |
| Security policy sync | `npm run check:security` | `0` | `PASSED` (`1.9.x`) |
| Release notes traceability | `npm run check:release-notes` | `0` | `PASS` |
| Marketplace listing validation | `npm run check:marketplace` | `0` | `PASS` (icon and all `5` GIFs verified) |
| Release rollback runbook policy | `npm run check:recovery` | `0` | `PASS` (`fallbackTag=v1.8.8@1bc117a0b0e7`) |
| End-to-end release acceptance | `npx vscode-test --label unitTests --grep "End-to-End Release Acceptance"` | `0` | `5 passing` (real Behave run, cancel, multi-root, untrusted, failure paths) |
| Real Behave sample execution | `python -m behave src/test/fixtures/behave/features/hello.feature` | `0` | `1 feature passed, 1 scenario passed, 3 steps passed` (`0.003s`) |

---

## 5. Behave-Specific Subsystem Coupling Inventory

A static audit across production TypeScript files (`src/**/*.ts`, excluding `src/test/**`) identified `38` modules containing Behave-specific assumptions.
The main integration seams to decouple during multi-framework work are:

| Subsystem | Primary Files & Symbols | Behave-Specific Assumptions |
|---|---|---|
| Execution & Process Orchestration | `src/execution.ts`, `src/behaveConfig.ts`, `src/testController.ts`, `assets/vscode_behave_formatter.py` | Spawns `behave` / `python -m behave` with `--format` pointing to `vscode_behave_formatter.py`; parses `behave.ini` / `.behaverc` / `pyproject.toml [tool.behave]`; reads `gherkinPowerTools.behave.execution` and `behave.additionalArguments`. |
| Execution Adapter & Inspector | `src/executionInspector/behaveAdapter.ts`, `src/executionInspector/defaultAdapters.ts`, `src/executionInspector/adapter.ts`, `src/executionInspector/analytics/grouping.ts` | Only `BehaveExecutionAdapter` is registered by default; parses `##VSCODE_BEHAVE_EVENT:` frames and `VSCODE_BEHAVE_EVENTS_FILE` NDJSON logs. Shared `ExecutionAdapter` contract and `ExecutionResultStore` are already framework-neutral. |
| Configuration & Onboarding | `src/configuration.ts`, `src/defaults.ts`, `src/activation/migration.ts`, `src/onboarding.ts`, `src/activation/walkthrough.ts`, `src/diagnostics.ts` | Configuration namespace lives under `gherkinPowerTools.behave.*`; `BehaveDetector` probes for Behave indicators; legacy migration targets `behave.command`; diagnostic report prints a `PYTHON & BEHAVE ENVIRONMENT` section. |
| Python Discovery & Step Matching | `src/discovery.ts`, `src/tokenizer.ts`, `src/stepMatcher.ts`, `src/cache.ts`, `src/environmentIndex.ts`, `src/unsupportedMatcherDiagnostics.ts` | Discovers `**/steps/**/*.py` and `environment.py`; parses `@given`/`@when`/`@then`/`@step` and `use_step_matcher(...)` (`parse`/`cfparse`/`re`); assumes global step visibility per workspace root rather than pytest fixture/conftest scoping; parses `context.execute_steps(...)`. |
| Workspace Graph & Impact | `src/graph.ts`, `src/impactAnalysis.ts`, `src/scenarioExpansion.ts` | Resolves Feature steps directly against global `SymbolCache` step definitions without a Python scenario-binding layer (`@scenario` / `scenarios()`); traverses `context.execute_steps(...)` calls. |
| Editor Intelligence & Code Generation | `src/completion.ts`, `src/hover.ts`, `src/definition.ts`, `src/inlayHints.ts`, `src/codeAction.ts`, `src/utils/stepDefinitionGenerator.ts`, `src/refactoring.ts` | Generates `from behave import ...` stubs accepting `(context, ...)` and `use_step_matcher`-adapted patterns; `environment.py` hooks/fixtures drive `@fixture.*` completions; `extractStep` emits `context.execute_steps(...)`. |
| CLI & Health Analytics | `src/cli/vscode-mock.ts`, `src/rules.ts`, `src/statistics.ts` | Uses `behave.stepGlobs` / `behave.ignoreGlobs` for static analysis; CLI and Health Dashboard operate statically without importing user Python modules. |

---

## 6. Known Limitations & Next Step

- **Requirement Ledger Boundary:** Individual item-by-item requirement auditing and disposition tracking is intentionally deferred to the next task in this milestone so this baseline snapshot remains purely observational with zero production source changes.
- **Local `pytest-bdd` Absence:** `pytest-bdd` is not currently installed in the local Python `3.13.17` environment; pinned offline fixture provisioning belongs to the Multi-Framework Foundation milestone.
- **Baseline Verifier:** Automated checks for this baseline snapshot and negative edge cases (missing tracking file, dirty tree, failing baseline command, unavailable runtime) live in `scripts/verify-baseline.js` and `src/test/suite/baselineSnapshotValidation.test.ts`.
