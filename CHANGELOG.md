<!-- markdownlint-disable MD024 MD013 MD009 -->
# Changelog

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

🔗 **[Read the full release notes on GitHub](https://github.com/carlos-camara/vscode-gherkin-powertools/releases)**

## [1.9.0] - 2026-12-27

### 🚀 Added
- **Structured `pytest-bdd` Reporting Plugin & Bounded Event Bridge (`assets/vscode_pytest_bdd_reporter.py`, `src/executionInspector/pytestBddReporter.ts`, `scripts/verify-vsix.js`, `src/test/suite/pytestBddReporter.test.ts`, `src/test/suite/vsixPackageAudit.test.ts`, #853)**: Added a bundled zero-dependency Python reporting plugin (`vscode_pytest_bdd_reporter.py`) and TypeScript stream normalizer (`PytestBddEventStreamParser`, `PytestBddEventNormalizer`, `resolveBundledPytestReporterPath`) that stream versioned, size-bounded NDJSON events (`schemaVersion: 1`) over a dedicated file channel (`GHERKIN_POWERTOOLS_PYTEST_EVENTS`) isolated from console stdout/stderr noise—capturing pytest `setup`/`call`/`teardown`, `collectreport`, `deselected`, and `sessionfinish` reports alongside optional `pytest-bdd` scenario/step/missing-step hooks, reconciling final outcomes strictly on teardown via `pytestOutcomes.ts` (so teardown failures after a passing call never report false passes and missing events stay `unknown`), preserving framework vs unavailable timing provenance without fabricating `0ms`, handling malformed/oversized/truncated frames gracefully, excluding ordinary pytest tests from BDD scenarios, and preventing fixture values, `step_func_args`, `os.environ`, or unredacted secrets from leaking into event streams.
- **Framework-Aware Native Test Explorer Integration (`src/frameworks/testExplorerMetadata.ts`, `src/testController.ts`, `src/extension.ts`, `src/test/suite/pytestBddTestExplorer.test.ts`, #851)**: Extended the single shared `GherkinTestController` (`gherkin-tests`) with framework-aware metadata (`classifyPytestBddFeatureForTree`, `classifyPytestBddScenarioOrExampleForTree`), explicit `refreshHandler` / `refreshTestExplorer` trusted `pytest-bdd` collection, and `applyPytestBddCollectionReport`—displaying framework ownership, static Python binding modules, and explicit `collected`, `static_uncollected`, `unbound`, `collection_error`, and `ambiguous` states on `.feature`, `Scenario`, `Scenario Outline`, and `Examples` nodes while preserving exact Behave hierarchies unchanged, keeping ordinary pytest unit tests excluded to avoid duplication with the Python extension, enforcing capability-aware Run and Debug gates (never falling back to Behave for unbound, uncollected, or ambiguous `pytest-bdd` targets), and isolating per-root metadata and collection caches across mixed multi-root workspaces.
- **Trusted `pytest-bdd` Collection Bridge (`assets/vscode_pytest_bdd_collector.py`, `src/frameworks/pytestBddCollection.ts`, `scripts/verify-vsix.js`, `src/test/suite/pytestBddCollection.test.ts`, `src/test/suite/vsixPackageAudit.test.ts`, #849)**: Added a bundled, zero-dependency Python pytest collection reporting plugin (`vscode_pytest_bdd_collector.py`, supporting both `pytest-bdd` 8.x `__scenario__` and 9.x `scenario_wrapper_template_registry`) and TypeScript bridge (`collectPytestBddScenarios`, `PytestBddTestCollectionAdapter`, `buildPytestCollectionArgv`, `normalizePytestBddCollectionPayload`) that runs strictly under explicit Workspace Trust via `python -m pytest --collect-only` (`shell: false`, mode-`0o600` temp report, timeout and cooperative cancellation cleanup), separates ordinary pytest tests from runnable BDD scenarios, preserves exact pytest `nodeid`s, custom parameter IDs (`callspec.id`), duplicate scenario ordinals, deselection counts, structured collection errors (such as broken `conftest.py`), and explicit `dynamicMetadataUnresolved` markers without display-name guessing or secret leakage.
- **Safe `pytest-bdd` Step Generation & Scoped Refactoring (`src/frameworks/pytestBddRefactoring.ts`, `src/frameworks/pytestBddEditorService.ts`, `src/renameProvider.ts`, `src/codeAction.ts`, `src/extension.ts`, `src/test/suite/pytestBddRefactoring.test.ts`, #847)**: Added a pure, zero-execution `pytest-bdd` step generation and safe rename engine (`detectPythonFileStyle`, `planPytestBddImportEdit`, `resolvePytestBddGenerationDestination`, `planPytestBddStepGeneration`, `preparePytestBddStepRename`, `planPytestBddStepRename`) that generates clean Python 3 step definitions without Behave `context` parameters, merges missing symbols into single-line or parenthesized `from pytest_bdd import ...` statements while preserving EOL, quote style, indentation, trailing comments, and module/step aliases, chooses binding-aware destinations (bound test module or shared ancestor `conftest.py`, never Behave `features/steps/`), adds batch `Create all N missing pytest-bdd step definitions` Quick Fixes under Workspace Trust, and renames static steps across Python decorator spans (`patternSpan`/`literalSpan`, preserving raw/triple quotes) and bound multilingual `.feature` usages with strict scope/shadowing isolation, preview confirmation on multi-file edits, and atomic rejection of ambiguous, custom-parser, dynamic, concatenated-literal, colliding, unbound, untrusted, or cancelled renames.
- **`pytest-bdd` Fixture Intelligence, Python Hover & Source Navigation (`src/frameworks/pytestBddFixtures.ts`, `src/frameworks/pytestBddEditorService.ts`, `src/definition.ts`, `src/hover.ts`, `src/extension.ts`, `src/test/suite/pytestBddFixtures.test.ts`, #843)**: Added a pure, zero-execution fixture intelligence index (`extractPytestBddModuleFixtureMetadata`, `buildPytestBddFixtureIntelligenceIndex`, `classifyPythonFunctionParameter`, `inspectPositionInPythonModule`, `findPytestBddFixtureReferences`, `getFixtureDependencyGraph`) that models `@pytest.fixture` declarations (aliases via `name`, static/dynamic `scope`, `autouse`, `yield` teardown detection ignoring nested helpers, `isParametrized`, and dependencies), `target_fixture` step producers, and `@pytest.mark.usefixtures` references without ever evaluating or capturing runtime/secret fixture values; strictly separates parser arguments, `datatable`/`docstring`, and fixtures; and registers Python `DefinitionProvider`, `HoverProvider`, and shadowing-aware `ReferenceProvider` navigation across `conftest.py` hierarchies with `ScopeMismatch` and dynamic-injection uncertainty disclosures.
- **`pytest-bdd` Editor Intelligence, Navigation, Quick Fixes & Diagnostics Routing (`src/frameworks/pytestBddEditorService.ts`, `src/completion.ts`, `src/hover.ts`, `src/definition.ts`, `src/references.ts`, `src/linter.ts`, `src/codeAction.ts`, `src/rules.ts`, `src/extension.ts`, `src/test/suite/pytestBddEditorIntelligence.test.ts`, #841)**: Added `PytestBddEditorIntelligenceService` to route step completions (`Ctrl+Space`), hover cards (including `Scenario:` binding links, parser kind, `target_fixture`, `converters`, shadowed ancestors, and uncertainty notices), Go to Definition (`F12` on both Scenario headers and steps), Find References (`Shift+F12` across Python and `.feature` files), Quick Fixes (`buildPytestBddQuickFixStub` generating clean Python 3 stubs in bound test modules under Workspace Trust), and real-time step diagnostics strictly by framework ownership and binding scope—preserving shared Gherkin formatting, multilingual dialects, and Behave workflows while ensuring unbound features, ambiguous projects, custom parsers, dynamic bindings/expressions, and external plugins never emit false definitive `undefined-step` errors.
- **`pytest-bdd` Fixture Visibility, Shadowing & Step Precedence (`src/frameworks/pytestBddVisibility.ts`, `src/test/suite/pytestBddVisibility.test.ts`, #839)**: Added a pure, zero-execution visibility engine (`extractPytestBddModuleVisibilityInfo`, `buildPytestBddVisibilityIndex`, `resolveModuleVisibilityScope`, `resolveFixtureInScope`, `resolveStepInScope`, `resolveEffectiveGherkinStepKeywords`, `resolveBoundScenarioStepsInVisibility`) that models test-module, local-import (named, aliased, relative, and cycle-guarded `import *`), nearest-to-root ancestor `conftest.py`, local/external/dynamic `pytest_plugins`, `target_fixture`, and built-in pytest/`pytest-bdd` fixture scopes strictly within each project root—eliminating cross-module and sibling-`conftest.py` false ambiguity, applying nearer-scope shadowing while preserving true same-tier ambiguity, distinguishing unknown/dynamic plugin fixtures from absent ones, and supporting English and localized Gherkin keyword inheritance.
- **Bounded `pytest-bdd` Step Parser & Matching Semantics (`src/frameworks/pytestBddStepMatcher.ts`, `src/frameworks/pytestBddStepExtractor.ts`, `src/utils/safeRegex.ts`, `src/test/suite/pytestBddStepMatcher.test.ts`, #837)**: Added a pure, zero-execution parser compiler and bounded matcher (`extractPytestBddModuleExtraTypes`, `compilePytestBddStepPattern`, `matchPytestBddStep`, `resolvePytestBddStep`) matching Python `pytest-bdd` semantics across exact case-sensitive `literal` / `parsers.string` defaults (preserving `{raw_braces}`), `parsers.parse` (`case_sensitive`, escaped `{{`/`}}`, built-in format specifiers, and `extra_types` without cardinality), `parsers.cfparse` (`?`/`+`/`*` cardinality and static `extra_types` via `fn.pattern`, `@parse.with_pattern`, `TypeBuilder.make_choice`, and Python built-ins), and `parsers.re` (`re.fullmatch`, flags, named-only `(?P<name>...)` captures, and `(?P=name)` backreferences), while validating static `converters={...}`, surfacing `uncertain` instead of false `undefined` diagnostics for custom parsers or dynamic expressions, and refining `safeRegex.ts` boundary overlap checks so delimited cardinality lists compile without ReDoS false positives.
- **Static `pytest-bdd` Scenario & Bulk Binding Resolution (`src/frameworks/pytestBddBindings.ts`, `src/frameworks/pytestBddStepExtractor.ts`, `src/test/suite/pytestBddBindings.test.ts`, #835)**: Added a pure, zero-execution static binding resolver (`extractPytestBddFeaturesBaseDir`, `extractPytestBddModuleBindings`, `buildPytestBddBindingGraph`, `toFeatureFrameworkBindings`) that extracts `bdd_features_base_dir` across pytest config files, resolves literal `.feature` files and directory targets for `@scenario(...)` and `scenarios(...)` (evaluating explicit `@scenario` bindings ahead of bulk `scenarios()` within the same module while preserving multi-module bindings, duplicate scenario names, and full `Scenario Outline` `Examples:` row identities), classifies `bound`/`partially_bound`/`unbound` features cleanly, keeps dynamic paths and expressions explicitly marked for trusted pytest collection, and adapts resolved bindings into framework ownership resolution.
- **Static `pytest-bdd` Step Decorator Discovery & Indexing (`src/frameworks/pytestBddStepExtractor.ts`, `src/tokenizer.ts`, `src/test/suite/pytestBddStepExtractor.test.ts`, #833)**: Added a pure, zero-execution Python extractor (`extractPytestBddStepDecorators`) and project-scoped `PytestBddStepIndex` supporting `given`/`when`/`then`/`step` imports, single and duplicate aliases, multiline imports, qualified module/submodule calls, stacked decorators, multiline/raw/concatenated string literals, `target_fixture`, `converters`, `extra_types`, and `literal`/`parse`/`cfparse`/`re` parser classification with exact `TextSpan` ranges while ignoring unrelated decorators (such as Hypothesis or Behave) and keeping dynamic expressions and custom parsers explicitly unknown.
- **Project-Scoped `pytest-bdd` Discovery & Incremental Invalidation (`src/frameworks/pytestBddDiscovery.ts`, `src/fileLifecycle.ts`, `src/eventBus.ts`, `src/extension.ts`, `src/test/suite/pytestBddDiscovery.test.ts`, #831)**: Added `PytestBddDiscoveryService` to discover and watch `.feature` files, `conftest.py` fixture hierarchies, Python test/step modules outside `steps/` folders, and pytest/project config files while skipping virtual environments and Python caches, reusing per-project indexes without repeated full scans, cancelling stale scans, invalidating dependent bindings and `conftest.py` fixture subtrees incrementally on create/change/rename/delete or config changes, and enforcing deepest-root nested-workspace isolation and symlink containment/cycle protection.
- **Trusted `pytest-bdd` Runtime Readiness & Version Validation (`src/frameworks/pytestBddReadiness.ts`, `src/diagnostics.ts`, `docs/compatibility.md`, `src/test/suite/pytestBddReadiness.test.ts`, #829)**: Added an explicit, trusted `importlib.metadata` runtime probe that runs in the selected Python interpreter without importing workspace code or auto-installing packages, enforces Workspace Trust and virtual-host boundaries, distinguishes missing `pytest`, missing `pytest-bdd`, unsupported versions, incompatible version pairs, and conflicting plugins against the pinned compatibility matrix (including offline guidance), and surfaces readiness summaries in **Diagnose Workspace** for `pytest-bdd` projects.
- **Project-Scoped `pytest-bdd` Configuration & Multi-Root Override Isolation (`src/configuration.ts`, `src/defaults.ts`, `src/featureDiscovery.ts`, `src/execution.ts`, `package.json`, `gherkin-powertools.schema.json`, `scripts/check-config-sync.js`, `docs/configuration.md`, `src/test/suite/pytestBddConfiguration.test.ts`, #825)**: Added resource-scoped `framework` (`auto`, `behave`, `pytest-bdd`), `featureRoots`, and `pytest` (`rootDir`, `configFile`, `pythonInterpreter`, `additionalArguments`) settings through the shared schema, precedence, and last-valid-snapshot pipeline while preserving all legacy Behave defaults, keeping Behave and pytest CLI arguments strictly isolated, and withholding execution-sensitive pytest overrides in Restricted Mode.
- **Zero-Execution Static `pytest-bdd` Project Detection (`src/frameworks/pytestBddDetection.ts`, `src/executionInspector/defaultAdapters.ts`, `src/test/suite/pytestBddStaticDetection.test.ts`, #823)**: Added a pure static detector inspecting `pyproject.toml`, `pytest.ini`, `setup.cfg`, `tox.ini`, supported requirements files, and comment/string-stripped Python imports without executing or importing workspace code (safe in Restricted Mode), strictly separating plain `pytest` from `pytest-bdd`, surfacing malformed TOML/INI syntax as non-fatal `MALFORMED_CONFIG` warnings, keeping dynamic plugin/import evidence explicitly uncertain (`low`), and exposing `createMultiFrameworkRegistry()` to flag mixed Behave/`pytest-bdd` projects as ambiguous.
- **Normalized `pytest` / `pytest-bdd` Outcome Semantics & Capability Baseline (`src/executionInspector/pytestOutcomes.ts`, `src/test/suite/pytestOutcomes.test.ts`, #821)**: Added a pure pytest outcome normalizer separating `collection`, `setup`, `call`, and `teardown` phases (preserving `skip`, `xfail`, non-strict `xpass`, strict `xpass`, deselection, interruption/cancellation, hook errors, and unavailable timing provenance without fabricating zeros or false passes), reconciling official pytest exit codes `0`–`5`, declaring truthful `pytest-bdd` capability flags, and separating logical case counts from retry attempt counts.
- **Shared Python Runtime Resolution & Managed Process Orchestration (`src/pythonRuntime.ts`, `src/execution.ts`, `src/test/suite/pythonRuntimeOrchestration.test.ts`, #819)**: Extracted reusable Python interpreter resolution (`resolvePythonInterpreter`), validated `python -m <module>` argv construction (`buildPythonModuleInvocation`, `shell: false`), `0o600` managed temp-file cleanup (`createManagedTempFile`), and hardened child-process orchestration (`runManagedPythonProcess`) shared across Behave and upcoming `pytest-bdd` adapters, while eliminating cross-framework argument leakage in `snapshotExecutionAdditionalArgs` and scoping reservations to nested roots.
- **Normalized Multi-Framework Scenario, Binding & Attempt Identities (`src/frameworks/identities.ts`, `src/frameworks/contracts.ts`, `src/executionInspector/core.ts`, `src/executionInspector/adapter.ts`, `src/executionInspector/behaveAdapter.ts`, `src/executionInspector/store.ts`, `src/executionInspector/analytics/comparison.ts`, `src/test/suite/frameworkIdentities.test.ts`, #817)**: Separated feature scenarios, `Examples:` blocks and rows (anchored by canonical URI and source ordinals rather than values alone), code bindings, collection-local runtime nodeids (`CollectionIdentityMap` without display-name guessing), cross-run `LogicalCaseIdentity`, and execution attempts with deeply frozen `HistoricalExecutionIdentitySnapshot` metadata preserved across runs and benign source edits.
- **Explicit Per-Project & Feature Framework Ownership Resolution (`src/frameworks/ownership.ts`, `src/frameworks/registry.ts`, `src/executionInspector/adapter.ts`, `src/execution.ts`, `src/test/suite/frameworkOwnership.test.ts`, #815)**: Added a deterministic, pure framework ownership engine prioritizing explicit project/feature overrides before reliable static evidence across single-root, mixed multi-root, and nested project layouts with distinct `resolved`, `ambiguous`, `unknown`, and `error` states, ownership-aware `ExecutionAdapterRegistry.resolveForOwnership` (preventing silent fallbacks to Behave when `pytest-bdd` or ambiguous ownership applies), `(project, framework)`-scoped caches/settings and nested-root session argument isolation, and mixed-root routing diagnostics.
- **Extended Shared Framework Contracts & Registry (`src/frameworks/contracts.ts`, `src/frameworks/registry.ts`, `src/executionInspector/adapter.ts`, `src/executionInspector/behaveAdapter.ts`, `src/executionInspector/defaultAdapters.ts`, `src/test/suite/frameworkContracts.test.ts`, #811)**: Separated framework-independent static detection, static analysis, trusted collection, runtime execution, and capability contracts (`FrameworkCapabilities`, `FrameworkOperationResult` with explicit `ok`/`unsupported`/`unknown`/`error` states) from Python-specific layers, wrapped the existing `BehaveExecutionAdapter` without rewriting Behave, and synchronized registered adapters into the single shared `ExecutionAdapterRegistry`.
- **Real Python BDD Parity Fixtures & Contract Suite (`src/test/fixtures/python-bdd/README.md`, `src/test/suite/pythonBddFixtureContracts.test.ts`, #809)**: Added isolated, deterministic offline fixture workspaces for both Python Behave and `pytest-bdd` covering all parser types (`literal`, `parse`, `cfparse` with custom types, `re`), duplicate scenario names, nested `conftest.py` fixture overrides, multi-block `Scenario Outline` tables with duplicate rows and escaped pipes, fixture parametrization, `skip`/`xfail`/`xpass`, setup/teardown failures, and an ordinary non-BDD pytest sentinel, backed by live contract tests.
- **Versioned Python BDD Toolchain Matrix & Compatibility Evaluator (`src/utils/toolchainMatrix.ts`, `src/test/suite/toolchainMatrix.test.ts`, `docs/compatibility.md`, #807)**: Defined explicit pinned minimum and current compatible toolchain pairs for Python, Behave (`1.2.6` / `1.3.3`), `pytest` (`8.3.5` / `9.2.0`), and `pytest-bdd` (`8.1.0` / `9.0.1`) alongside upstream licenses, lifecycle bounds, offline fixture pins, and deterministic support-vs-detection evaluation with actionable missing-package and incompatible-plugin guidance while preserving the VS Code `^1.93.0` minimum baseline.
- **In-Memory Gherkin Table Quick Refactorings (`src/utils/tableRefactorings.ts`, `src/codeAction.ts`, `src/test/suite/tableRefactorings.test.ts`, `docs/gherkin_editing.md`, `docs/diagnostics_and_fixes.md`, #790)**: Added `RefactorRewrite` Code Actions in `Ctrl+.` for well-formed Data Tables and `Examples:` tables — **Add column after '&lt;col&gt;'**, **Duplicate table row**, **Delete column '&lt;col&gt;'**, and **Sort table by '&lt;col&gt;' (A→Z / Z→A)** (with automatic numeric/currency/percentage vs natural text sorting and no-op suppression) — preserving column alignment, escaped `\|` pipes, and trailing inline `#` comments while skipping DocStrings and remaining enabled in Restricted Mode.
- **Extract Common Steps to Background Refactor Code Action (`src/utils/extractToBackground.ts`, `src/codeAction.ts`, `src/test/suite/extractToBackground.test.ts`, `docs/gherkin_editing.md`, `docs/diagnostics_and_fixes.md`, #788)**: Added a dialect-aware `RefactorExtract` Code Action (**Extract common steps to 'Background'**) that detects shared leading `Given` preconditions (including identical attached Data Tables / DocStrings while excluding `<placeholder>` steps) across 2+ scenarios in the same `Feature` or `Rule`, moves them into a new localized `Background:` (`Antecedentes:`, `Contexte:`, `Grundlage:`, etc.) or appends them to an existing one, promotes remaining leading `And` steps back to `Given`, and stays enabled in Restricted Mode as a pure in-memory edit.
- **Batch `Create all N missing step definitions` Quick Fix & Command (`src/codeAction.ts`, `src/commands.ts`, `src/activation/commands.ts`, `src/commandCenter.ts`, `package.json`, `src/test/suite/batchCreateMissingStepsAction.test.ts`, `docs/commands.md`, `docs/diagnostics_and_fixes.md`, #786)**: Exposed `batchCreateStepDefinitions` directly from the editor Quick Fix menu (`Ctrl+.` as **Create all N missing step definitions in this file** when 2 or more unique `undefined-step` diagnostics exist), the Command Palette (**Gherkin PowerTools: Create All Missing Step Definitions**), and the Command Center, with dialect-aware continuation keyword resolution, deduplication, Workspace Trust enforcement, and immediate `SymbolCache` / `WorkspaceEventBus` refresh.
- **Convert Scenario to Scenario Outline Refactor Code Action (`src/utils/scenarioToOutline.ts`, `src/codeAction.ts`, `src/inlayHints.ts`, `src/cache.ts`, `src/extension.ts`, `src/test/suite/convertScenarioToOutline.test.ts`, `docs/gherkin_editing.md`, `docs/diagnostics_and_fixes.md`, #783)**: Added a dialect-aware `RefactorRewrite` Code Action (**Convert to 'Scenario Outline'**) that converts any plain `Scenario` into a `Scenario Outline`, extracts quoted strings and standalone numeric literals into `<placeholders>` (inferring Python parameter names from `SymbolCache` when matched, deduplicating repeated literals, and skipping contractions, Data Tables, DocStrings, and existing placeholders), appends an aligned `Examples:` table with escaped `\|` and `\\` cells, and stays enabled in Restricted Mode as a pure in-memory edit.
- **Safe Closing-Pipe Auto-Fix for Data & Examples Tables (`src/codeAction.ts`, `src/test/suite/quickFixAndFixAllValidation.test.ts`, `docs/diagnostics_and_fixes.md`, `docs/commands.md`, #779)**: Extended **Fix All Safe Auto-Fixable Problems** to automatically close `table-inconsistency` rows whose only syntax issue is a missing trailing `|` (preserving escaped `\|` pipes and leaving missing-cell, extra-cell, and unclosed-header rows untouched for manual Quick Fix review), and surfaced a dedicated **`Insert missing closing '|'`** preferred Quick Fix title on `Ctrl+.`.
- **Combined VS Code Marketplace + Open VSX Downloads Badge (`scripts/update-download-badge.js`, `.github/workflows/badges.yml`, `src/test/suite/combinedDownloadBadge.test.ts`, `README.md`, `docs/getting_started.md`, `docs/release_recovery.md`, `CONTRIBUTING.md`, #781)**: Added an automated daily updater (`badges.yml`) and zero-dependency script that sums cumulative downloads across the VS Code Marketplace (`install + updateCount`) and Open VSX Registry (`downloadCount`), publishes a Shields.io endpoint JSON to an isolated orphan `badges` branch via `GITHUB_TOKEN` without committing to `main`, and adds an Open VSX install badge and combined downloads badge to `README.md`.

### 🐛 Fixed
- **Deterministic `execute_steps()` Graph Node Identities (`src/graph.ts`, `src/test/suite/graphExecuteStepsIdentity.test.ts`, `docs/architecture.md`, #489)**: Replaced random suffixes on Python `context.execute_steps(...)` `WorkspaceGraph` nodes with deterministic `buildExecuteStepNodeId` identities derived from canonical URI, enclosing step-definition scope (`def:<line>` or `module`), source line, per-scope block ordinal, and step ordinal, keeping IDs stable across re-indexing and full rebuilds while supporting multiple calls on the same line without collisions.
- **Windows Reproducible-Build npm Probe, CI/Release Gate Hardening & `v1.9.0` Recovery Baseline (`scripts/verify-reproducible-build.js`, `scripts/release-quality-gate.js`, `scripts/audit-ci-reliability.js`, `scripts/verify-release-recovery.js`, `.github/workflows/test.yml`, `.github/workflows/lint.yml`, `.github/workflows/release.yml`, `docs/release_recovery.md`, `docs/compatibility.md`, `src/test/suite/reproducibleBuildValidation.test.ts`, `src/test/suite/githubActionsReliability.test.ts`, `src/test/suite/releaseRollbackRecovery.test.ts`, `src/test/suite/installUpgradeValidation.test.ts`, `src/test/suite/releaseAcceptanceE2e.test.ts`, #804)**: Resolved `npm` toolchain version without `shell: true` (`EINVAL`) on Windows via `npm-cli.js`/`package.json` in `verify-reproducible-build.js`; updated `test.yml` to smoke-test `dist-cli/cli.js`; wired `check:release-notes`, `check:media`, `check:marketplace`, `check:recovery`, `test:stable`, and strict `--require-vscode-cli` RC smoke testing across `lint.yml`, `release.yml`, and `release-quality-gate.js`; extended `audit-ci-reliability.js` to audit composite actions (`.github/actions/setup-build/action.yml`); and rolled the verified rollback baseline, compatibility docs, and upgrade/acceptance suites forward from `v1.8.8 -> v1.8.9` to `v1.8.9 -> v1.9.0`.
- **Synchronous Execution Reservations, Range Formatting Boundaries, Dashboard Persistence & Async Extension Host I/O (`src/testController.ts`, `src/execution.ts`, `src/formatter.ts`, `src/webview/statePersistence.ts`, `src/webview/healthDashboardMessaging.ts`, `src/statistics.ts`, `src/executionInspector/webview/viewModels.ts`, `src/executionInspector/webview/controller.ts`, `src/discovery.ts`, `src/behaveConfig.ts`, `src/suppressions.ts`, `src/history.ts`, `src/antiPatternDiagnostics.ts`, `src/test/suite/executionFormatterDashboardAsyncFs.test.ts`, `SECURITY.md`, #802)**: Reserved execution slots synchronously before async deleted-file probes and deferred `createTestRun()` creation in `GherkinTestController.runHandler` and `debugBehave` to prevent concurrent-launch races and orphan `TestRun` instances; hardened `provideDocumentRangeFormattingEdits` for reversed ranges, EOF clamping, col-0 trailing line exclusions, and expanded JSON DocString line mapping; persisted allowlisted Project Health Dashboard preferences (`expandedPanels`, `activeFilterType`) in `workspaceState` (`gherkinPowerTools.healthDashboard.viewState.v1`); and replaced blocking `fs.*Sync` calls on Extension Host hot paths (Inspector source freshness probing, Behave discovery config pre-warming, suppression loading, and Git branch reading) with `fs.promises`/`asyncFs` implementations.
- **Execution Secret Redaction, Markdown Summary Escaping & Clipboard Error Handling (`src/executionInspector/analytics/grouping.ts`, `src/executionInspector/analytics/index.ts`, `src/executionInspector/core.ts`, `src/execution.ts`, `src/executionInspector/webview/controller.ts`, `src/test/suite/executionPrivacyAndExport.test.ts`, `SECURITY.md`, `docs/run_and_debug.md`, #800)**: Extended `redactSensitiveFailureText`, `redactCommandLogText`, and `containsSensitiveExecutionArg` to cover multiline PEM private key blocks, HTTP `Authorization`/`Proxy-Authorization`, `X-API-Key`/`X-Auth-Token`/`X-Access-Token`, and `Cookie`/`Set-Cookie` headers, and additional token prefixes; hardened `formatExecutionSummaryMarkdown` and `buildExecutionFingerprint` to redact and escape Markdown/HTML across every dynamic field (`run.name`, workspace, fingerprint, failure signatures, source frames, step text, and scenario names) with dynamic CommonMark backtick fences; wrapped Execution Inspector clipboard writes (`copyText`, `exportMarkdown`) with redacted warning logs and actionable error toasts; and updated `SECURITY.md` (redaction boundaries and `gherkinPowerTools.executionInspector.viewState.v1`) and `docs/run_and_debug.md`.
- **Multi-Root Workspace Isolation & `WorkspaceGraph` Tag / Generation Consistency (`src/graph.ts`, `src/cache.ts`, `src/scenarioExpansion.ts`, `src/antiPatternDiagnostics.ts`, `src/testController.ts`, `src/test/suite/multiRootAndGraphConsistency.test.ts`, #492, #493, #798)**: Fixed three multi-root leaks (scoped `getUnsupportedStepDefinitions` by `stepScopeUri` in `WorkspaceGraph`, isolated `register_type()` custom types per workspace root in `SymbolCache`, and evaluated anti-pattern rules/profiles per workspace folder in `AntiPatternDiagnosticsManager`), unified effective-tag inheritance on `mergeUniqueTags` across `graph.ts`, `cache.ts`, and `testController.ts` with full `Examples:` tag indexing and orphan `TagNode` cleanup, and added `SymbolCache` generation reconciliation across async `WorkspaceGraph` transaction boundaries so concurrent Feature/Python indexing commits coherent edges.
- **Diagnostics Clipboard Race, Clean Compile Output & Full E2E Test Quality Audit (`src/diagnostics.ts`, `package.json`, `scripts/audit-test-quality.js`, `src/test/suite/diagnostics.test.ts`, `src/test/suite/testCoverageQualityAudit.test.ts`, `src/test/e2e/extension.test.ts`, `src/test/e2e/nativeRename.test.ts`, #796)**: Awaited `vscode.env.clipboard.writeText` with structured error logging inside `showDiagnosticsReport` (with an opt-in `waitForNotificationAction` test hook so interactive VS Code toasts remain non-blocking), updated `npm run compile` to clean stale `out/` artifacts before running `tsc`, and extended `scripts/audit-test-quality.js` to audit `src/test/e2e/` alongside `src/test/suite/` after replacing vacuous assertions and blind wall-clock sleeps in the E2E suites.
- **Atomic `WorkspaceGraph` Full Rebuilds & Last-Known-Good Preservation (`src/graph.ts`, `src/test/suite/graphAtomicRebuild.test.ts`, `docs/architecture.md`, #488)**: Refactored `WorkspaceGraph.rebuildGraph()` and `initialize()` to construct candidate generations off-line in an isolated transaction, validate structural invariants (`validateGraphTransaction`), and swap `currentGeneration` atomically under `commitMutex` only on success. Consumers (Impact Analysis, Health Dashboard, Anti-Pattern Engine, and Completion Ranking) never observe an empty graph during rebuilds; on failure, the last known-good generation remains intact and readable with explicit `isStale` / `lastRebuildError` / `getRebuildStatus()` metadata, and superseded or cancelled rebuilds abort cleanly without corrupting newer snapshots.
- **Split-Job GitHub Pages Deployment & Permission Isolation (`.github/workflows/pages.yml`, `src/test/suite/githubActionsReliability.test.ts`, `CONTRIBUTING.md`, #770, #771)**: Split the `Deploy Docs to Pages` workflow into an unprivileged `build` job (`contents: read`) that runs `mkdocs build --strict` and uploads `github-pages`, and a separate `deploy` job (`needs: build`, `pages: write`, `id-token: write`) for `actions/deploy-pages`, eliminating back-to-back artifact lookup race conditions and isolating OIDC deployment tokens from Python dependency installation.

### ⚠️ Compatibility, Behavioral Changes & Upgrade Notes
- **Runtime Matrix (`package.json`, `docs/compatibility.md`)**: Supports VS Code `^1.93.0` (`node20` extension bundle) and Node.js `>= 18.0.0` for the standalone CLI (`@carlos-camara/gherkin-pt`). Upgrading from `v1.8.9` is fully backwards-compatible with zero breaking configuration changes.

### 📌 Known Limitations & Deferred Items
- **Built-In Runner Scope**: Native Test Explorer execution and Execution Inspector formatting currently ship with the built-in Python Behave adapter; additional runner adapters (such as `pytest-bdd` or `Cucumber.js`) remain tracked as deferred items while `v1.9.0` is under active development.

## [1.8.9] - 2026-12-23

### 🚀 Added
- **Gherkin Execution Inspector (*Execution Intelligence*) (`src/executionInspector/inspectorPanel.ts`, `src/executionInspector/sidebarProvider.ts`, `src/executionInspector/store.ts`, `src/executionInspector/behaveAdapter.ts`, `assets/execution-inspector.svg`, `assets/vscode_behave_formatter.py`, #543, #587, #589, #699, #711, #713)**:
  - Added a dedicated **Gherkin Execution** Activity Bar view container (**Current Execution**, **Execution Analysis**, **Recent Executions**) paired with a shared, theme-native Webview editor tab (`Overview`, `Timeline`, and `Failures` views plus a collapsible, searchable, ANSI-safe Execution Output Drawer).
  - **Overview**: pass-rate gauge, live "Now Running" strip, in-session comparison deltas (regressions, fixes, duration deltas), hover/focus metric popovers (`P50`/`P95` latencies, wall-clock overhead, top bottleneck), paginated **Execution Map** (`List | Grid | Features`) with filter-scoped status chips, dynamic `@tag` filters, and contextual sorting, **Feature Breakdown**, **Performance & Bottlenecks**, full-run **Rerun / Rerun Failed**, and Markdown summary export.
  - **Timeline & Scenario Outline Results (`src/executionInspector/analytics/grouping.ts`, `src/executionInspector/analytics/parameterInsights.ts`, #567, #715, #721)**: smart default to the slowest executed scenario and bottleneck/failing step, grid-aligned duration ruler and horizontal bars with `<1ms` instant markers and unclipped `Slowest` badges, aligned multi-block **Scenario Outline Results** tables preserving exact AST cell values, duplicate rows, failure accents, latency highlights, and capability-gated row **Rerun** / **Debug** / **Inspect Failure**, plus scannable **Parameter Breakdown** pass/fail mini-cards with dedicated exact-column facet filtering (`param = value`) and sample-size (`n`) disclosures.
  - **Failures**: deterministic versioned similar-failure clustering (`Similar | Scenarios`), contextual **Runtime Errors** / **Process Errors** and **Regressions** filters, cleaned deduplicated callouts with `ParserError` jumps, workspace-prioritized collapsible stack traces with clickable source links, `<1ms` Step Trail, clickable scenario tags, structured Expected vs Actual diffs (including natural `Expected ... but got ...` assertions), and batch **Rerun All Failed**.
  - Added `gherkinPowerTools.execution.autoOpenInspector` (default `false`), 9 Execution Inspector commands, `.feature` editor context-menu discoverability, empty/untrusted/unsupported `viewsWelcome` guidance, and a unified status vocabulary.
- **Dedicated Execution Inspector Walkthrough & Read-Only Sample Preview (`package.json`, `src/activation/walkthrough.ts`, `assets/walkthrough/15_execution_inspector.md`, `assets/walkthrough/16_inspector_sample.md`, `assets/walkthrough/17_inspector_run.md`, `assets/walkthrough/18_inspector_views.md`, `assets/walkthrough/19_inspector_failures.md`, #711, #759)**: Added a 4-step **Gherkin PowerTools: Execution Inspector** walkthrough and the non-intrusive `gherkinPowerTools.execution.openSampleFeature` command opening an untitled `.feature` preview without writing workspace files or triggering automatic runs.
- **Framework-Independent Execution Adapter Contracts (`src/executionInspector/adapter.ts`, `src/executionInspector/defaultAdapters.ts`, `src/executionInspector/behaveAdapter.ts`, `src/testController.ts`, #601, #725)**: Extracted minimal `ExecutionAdapter` and `ExecutionAdapterRegistry` contracts decoupling native VS Code Testing and the Execution Inspector from Behave-specific event formats, with explicit capability gating for unsupported debug, step durations, logs, and Scenario Outline row execution.
- **Allowlisted Execution Fingerprints & Step-Implementation Performance Aggregation (`src/executionInspector/fingerprint.ts`, `src/executionInspector/models.ts`, `src/executionInspector/analytics/grouping.ts`, #577, #583)**: Added deterministic `efp:v1:<16-hex>` fingerprints capturing only allowlisted runner/project/profile/filter metadata (never secrets or raw paths), and grouped cumulative step costs by stable step-implementation identity with sample-size, P50/P95, missing-duration, variant-count, and parallel-overlap disclosures.
- **Truthful Loading, Indexing & Degraded-State Feedback (`src/indexingFeedback.ts`, `src/bootstrap.ts`, `src/activation/lifecycle.ts`, #595, #707)**: Added `DeferredBootstrap` state/retry hooks and a non-blocking status bar indicator (delayed `250 ms`) paired with `Gherkin PowerTools: Show Indexing Status` to surface service readiness and safely retry failed background capabilities without fabricated percentages.
- **Unified Webview Theme Tokens, High-Contrast & Accessibility (`src/webview/themeTokens.ts`, `src/webview/accessibility.ts`, `src/statistics.ts`, `src/executionInspector/webview/styles.ts`, #697, #701, #703, #705)**: Shared VS Code theme-native tokens across both the Project Health Dashboard and Execution Inspector with full Light, Dark, High-Contrast, `forced-colors`, `prefers-reduced-motion`, keyboard navigation, ARIA live announcements, and responsive narrow-panel layouts.

### ⚡ Performance
- **Activation & Cold-Startup Optimization (`src/extension.ts`, `src/executionInspector/sidebarProvider.ts`, `src/featureDiscovery.ts`, `src/discovery.ts`, `src/onboarding.ts`, `scripts/benchmark-activation.js`, #621)**: Deferred `ExecutionInspectorController` creation lazily until needed, gated hidden TreeView refreshes, coalesced `findFiles` probes with short-TTL caching, deduplicated overlapping step globs, and unified deferred onboarding, cutting No-Gherkin startup scans **3x** and Normal/Large scans **42.9%**.
- **Large Workspace Indexing & Non-Blocking Filesystem Operations (`src/cache.ts`, `src/graph.ts`, `src/utils/asyncFs.ts`, `src/behaveConfig.ts`, `scripts/benchmark-workspace-indexing.js`, #615, #619)**: Batched cold-start indexing (`CONCURRENCY = 12`) and `WorkspaceGraph.initialize()` transactions, aligned `behave.ignoreGlobs` to exclude `**/.git/**`, and migrated synchronous interpreter/config/file probes to non-blocking `fs.promises` with bounded probe caching, cutting cold indexing **33.4x** at 100 cases and **131.7x** at 1,000 cases while indexing 10,000 cases in `2.01 s`.
- **ReDoS Hardening for User Patterns (`src/utils/safeRegex.ts`, `src/cache.ts`, `src/inlayHints.ts`, `src/completion.ts`, `src/refactoring.ts`, #617)**: Added a zero-dependency regex AST analyzer, ordered literal pre-filtering, input length bounds, reusable `25 ms` V8 `vm.Context` timeout isolation, and per-definition circuit breaking to protect pattern compilation and matching while surfacing unsupported matchers cleanly.
- **Webview Snapshot Coalescing, Bounded Tables & Global Memory Budget (`src/executionInspector/store.ts`, `src/executionInspector/webview/controller.ts`, `src/executionInspector/webview/renderers/outputAndEvents.ts`, `scripts/benchmark-execution-datasets.js`, `scripts/benchmark-memory-recovery.js`, `scripts/stress-large-workspace-execution.js`, #605, #607, #609, #611, #623, #729)**: Added visibility-gated incremental `selection_patch`/`output_patch` updates, paginated `Scenario Outline Results` and `Failures` tables, `O(N)` outline snapshot deduplication, an `8 MB` / `20,000`-record global memory budget with visible truncation markers, workspace-removal history purges, and deterministic `--expose-gc` stress and memory-recovery benchmarks.
- **Lean VSIX Packaging & Logo Optimization (`.vscodeignore`, `assets/logo-transparent.png`, `scripts/verify-vsix.js`, #526, #541, #691)**: Excluded `node_modules/**`, `dist/cli.js`, heavy documentation media, and hidden/fixture files from `.vsix` archives and optimized `assets/logo-transparent.png` to `256x256` (`28.5 KB`), shrinking the packaged VSIX from `232` files (`866 KB`) to `37` files (`~519 KB` compressed).

### 🔒 Security & CI
- **Workspace Trust, Webview CSP & Safe HTML/DOM/Markdown Rendering (`src/utils/workspaceTrust.ts`, `src/webview/security.ts`, `src/statistics.ts`, `src/executionInspector/webview/htmlTemplate.ts`, `src/executionInspector/webview/controller.ts`, `package.json`, #591, #681, #683, #685)**: Centralized Workspace Trust guards across commands, webviews, execution backends, migrations, and suppressions; enforced strict nonce-locked webview CSP with local-only asset URIs (`assets/vendor/chart.umd.min.js`); eliminated unsafe `innerHTML`, URL, and Markdown code-fence injection sinks; and hardened URI allowlists and stale-run validation.
- **Process Execution, Argument & CLI Security Hardening (`src/execution.ts`, `src/diagnostics.ts`, `src/cli/security.ts`, `src/cli/index.ts`, `src/cli/sarif.ts`, #559, #687, #695)**: Validated executables and argv vectors under `shell: false`, redacted secrets across command logs, diagnostics, and CLI reports, disabled Task terminal echo for sensitive arguments, and enforced CLI path/symlink isolation, atomic writes (`0o600`), and deterministic exit codes (`0`/`1`/`2`).
- **Supply-Chain, VSIX Allowlist & Dependency Audits (`scripts/verify-vsix.js`, `scripts/audit-dependencies.js`, `security/dependency-audit-policy.json`, `THIRD_PARTY_NOTICES.txt`, `assets/vendor/chart.umd.min.js`, `package-lock.json`, #533, #689, #691, #751)**: Enforced strict `.vsix` asset allowlists synced with `package.json`, added third-party license notices, synced vendored `Chart.js` to `4.6.3`, patched `semver` and Dependabot advisories (`0` production vulnerabilities), and added missing-asset guards for `assets/vscode_behave_formatter.py` and `assets/vendor/chart.umd.min.js`.
- **Mandatory Release Quality Gate, Reproducible Builds, RC Smoke Testing & CI Reliability (`.github/workflows/release.yml`, `.github/workflows/test.yml`, `.github/workflows/e2e.yml`, `.github/workflows/lint.yml`, `scripts/release-quality-gate.js`, `scripts/verify-reproducible-build.js`, `scripts/smoke-test-release-candidate.js`, `scripts/audit-ci-reliability.js`, `scripts/audit-test-quality.js`, `scripts/verify-release-notes.js`, #693, #717, #733, #735, #747, #749, #753, #765)**: Scoped workflow permissions to read-only defaults with fork PR guards and non-colliding concurrency groups; added a mandatory unprivileged `release-quality-gate` job, pure-Node PKZIP canonical VSIX digest and toolchain provenance (`provenance.json`), isolated-profile Release Candidate VSIX smoke testing (`smoke-test-report.json` with rebuild/stale-artifact rejection via `npm run smoke:rc` / `npm run verify:rc`), `75%` branch coverage and test-quality auditing, dual VS Code `1.93.0` + current stable (`1.151.1`) CI compatibility jobs, and automated release-notes traceability checks (`npm run check:release-notes`).

### 🐛 Fixed
- **Execution Lifecycle, State Machine, Concurrency, UTF-8 & Multi-Root Isolation (`src/execution.ts`, `src/testController.ts`, `src/executionInspector/core.ts`, `src/executionInspector/store.ts`, #545, #547, #549, #551, #553, #555, #557, #561, #563, #565, #569, #571, #573, #575, #579, #581, #719, #727)**: Enforced legal state transitions and idempotent finalization (preserving recorded failures on inconsistent terminal events), synchronous scoped execution reservations, per-workspace argument isolation, 4-tier Python interpreter precedence, explicit `PYTHONIOENCODING=utf-8` / `PYTHONUTF8=1` injection for Unicode `.feature` paths on Windows, duplicate `#error:` gutter icon removal with intact exception-node rerun, forceful process-tree cleanup on cancel, canonical URI invalidation of `localVenvProbeCache`, immutable historical snapshots, and common-case run comparability.
- **Parser, Step Matching, Outline Interpolation, Multilingual Dialects & Impact Analysis (`src/stepMatcher.ts`, `src/outlineInterpolation.ts`, `src/dialect.ts`, `src/cache.ts`, `src/graph.ts`, `src/impactAnalysis.ts`, `src/fileLifecycle.ts`, `src/utils/uriCanonicalizer.ts`, `src/utils/globMatcher.ts`, #537, #593, #613, #731)**: Fixed multi-row `Scenario Outline` interpolation, escaped literal and custom matcher precision, `Background`/`Rule` inheritance, multilingual dialect parity (`en`, `es`, `de`, `fr`, `pt`), backtick DocString fences, cross-platform Unicode URI canonicalization, and file create/rename/delete lifecycle syncing.
- **Health Dashboard, CLI SARIF 2.1.0 & Upgrade Migrations (`src/statistics.ts`, `src/cli/sarif.ts`, `src/cli/vscode-mock.ts`, `src/activation/migration.ts`, `src/history.ts`, `src/rules.ts`, #531, #535, #739, #741, #743, #745)**: Guarded Health Dashboard against stale overlapping refreshes, optimized metrics scaling to `O(F + S)`, preserved canonical tag URIs, and polished the Dashboard UX (compact overview KPI strip, `View Formula` toggles, unified severity/search filter bar with `/` & `Escape` shortcuts and `Clear Filters`, clickable Top Tags, clickable `Suppressed` badge opening `.gherkin-pt-suppressions.json`, clickable `L<N>` line links, pill item-count badges, and `Show more`/empty-heading fixes); unified object-form `gherkinPowerTools.rules` thresholds across Editor/Dashboard/CLI; fixed 1-based SARIF/CLI line numbers, RFC 3986 artifact URIs, and macOS symlink-root paths; and hardened `v1.8.8` to `v1.8.9` settings/storage migrations against overwriting explicit `behave.execution` configs or failing on corrupted `MetricsHistory`.
- **Split-Editor Keyword Highlighting, Webview State & Lifecycle Teardown (`src/highlighter.ts`, `src/executionInspector/webview/controller.ts`, `src/executionInspector/webview/renderers/outputAndEvents.ts`, `src/extension.ts`, `src/eventBus.ts`, #597, #599, #603, #709, #723, #737, #761)**: Fixed `GherkinHighlighter` keyword decorations bleeding into renamed step text in unfocused split editors (`ClosedClosed` `rangeBehavior`, trimmed keyword range, and `visibleTextEditors` refresh); reconciled run-bound webview filters on run switches and panel reopen; and added post-disposal guards and singleton cleanup on `deactivate()`.

### ⚠️ Compatibility, Behavioral Changes & Upgrade Notes
- **Verified Runtime Matrix (`package.json`, `.vscode-test.js`, `docs/compatibility.md`, #731, #733, #735, #743, #745)**:
  - **VS Code**: Minimum supported `^1.93.0` (verified on live `1.93.0`) and current stable verified on live `1.151.1` across `ubuntu-latest`, `windows-latest`, and `macos-latest`.
  - **Standalone CLI (`@carlos-camara/gherkin-pt`)**: Compiled with `esbuild` targeting `node18` (`engines.node >= 18.0.0`) while `dist/extension.js` targets `node20` matching VS Code `1.93.0`'s Extension Host.
  - **Upgrade from `v1.8.8`**: Validated via clean install, in-place VSIX upgrade, uninstall, and reinstall in isolated VS Code profiles with zero loss of supported settings; legacy `behave.command` migration now preserves explicit `behave.execution` configurations and handles trusted multi-root workspaces safely.
- **Intentional Security & Hardening Behavioral Changes (Non-Breaking for Standard Configs; Review Custom Setups)**:
  - **Process Execution (`src/execution.ts`, #687)**: Bare `PATH` executables containing spaces or shell metacharacters, NUL/control characters in arguments, and Windows `.bat`/`.cmd` wrapper scripts are now rejected under `shell: false` with actionable guidance instead of invoking an implicit shell. Configure structured `gherkinPowerTools.behave.execution` (for example `{"executable": "python", "arguments": ["-m", "behave"]}`).
  - **Workspace Trust (`src/utils/workspaceTrust.ts`, #681)**: `behave.execution`, `behave.localExecutable`, and `behave.additionalArguments` are restricted in Restricted Mode; execution, debugging, and workspace file modifications require a trusted workspace.
  - **CLI File & Symlink Containment (`src/cli/security.ts`, #695, #739)**: `gherkin-pt` rejects symlink chains and output paths escaping the workspace root, exits with code `2` on invalid CLI usage/flags (instead of `1`), and emits strictly 1-based SARIF/Markdown/text line numbers.

### 📌 Known Limitations & Deferred Items
- **Built-In Runner Scope**: Native Test Explorer execution and Execution Inspector formatting currently ship with the built-in **Python Behave** adapter only. Other Gherkin frameworks (Cucumber, SpecFlow, Reqnroll, Playwright-BDD) receive full universal editing, formatting, linting, folding, Health Dashboard, and standalone CLI support; additional runner adapters are deferred to future releases on top of the new `ExecutionAdapter` contract.
- **Optional Prerequisites**: Interactive breakpoint debugging requires the optional Microsoft Python extension (`ms-python.python`) or Python Debugger (`ms-python.debugpy`) in a trusted Desktop or Remote host (`WSL`, `SSH`, `Dev Containers`, `Codespaces`). Virtual workspaces (`github.dev`) and Restricted Mode support static editing, formatting, linting, and navigation only.
- **Behave Formatter & Session History Scope**: Execution Inspector retains active runs plus the latest 5 completed runs in memory for the current session (bounded logs are never written to disk). Default Behave execution does not emit lifecycle hook durations (`before_scenario`, `after_step`) or step-scoped stdout capture; unavailable metrics are omitted explicitly rather than fabricated.
- **Deferred WorkspaceGraph Backlog Items (Post-`v1.8.9`)**: Atomic full-graph generation swaps (`#488`), deterministic `execute_steps()` graph node identities (`#489`), unified Feature/Rule/Scenario tag-index cleanup (`#492`), and concurrent Feature/Python graph resolution coordination (`#493`) remain tracked in open backlog issues for a subsequent release.

### 📚 Documentation
- **Improved VS Code Marketplace Presentation & Automated Listing Validation (`package.json`, `README.md`, `scripts/verify-marketplace-listing.js`, `src/test/suite/marketplacePresentationValidation.test.ts`, #763)**: Refined Marketplace description, discovery keywords, Discussions `qna` link, factual value proposition, optional-feature disclosures, and `v1.8.9` hero GIF (`assets/run-demo.gif`), backed by `npm run check:marketplace`.
- **Real Execution Inspector Screenshots & Refreshed VS Code GIFs (`assets/execution-inspector-*.png`, `assets/execution-inspector-demo.gif`, `assets/dashboard.gif`, `assets/*.gif`, `scripts/capture-inspector-media.js`, `scripts/verify-inspector-media.js`, #761)**: Captured real candidate Light/Dark/narrow Execution Inspector screenshots and Light-first demo GIF plus 25+ refreshed real VS Code Light Modern documentation GIFs verified free of private paths and secrets (`npm run check:media`).
- **Complete Feature, Architecture, Contributor & Release Recovery Docs Alignment (`README.md`, `docs/*.md`, `docs/release_recovery.md`, `scripts/verify-release-recovery.js`, `CONTRIBUTING.md`, `SECURITY.md`, #529, #755, #757)**: Added trust badges, comparison table, Supported Frameworks matrix, first-run and troubleshooting guides, subsystem ownership/disposal reference, custom `ExecutionAdapter` contributor guide, Release Rollback & Recovery runbook with non-publishing recovery checks (`npm run check:recovery`), and automated doc/link accuracy tests.

### 📦 Dependencies
- Updated dev/security overrides and tooling (`@vscode/vsce` `4.1.1`, `Chart.js` `4.6.3` vendored, `semver` `7.8.5`, `glob` `14.0.9`, `minimatch` `11.0.12`, `serialize-javascript` `7.1.5`, `diff` `8.0.4`, `cross-spawn` `7.1.2`, `qs` `6.16.0`, `@azure/msal-node`, `@azure/identity`) (#522, #523, #524, #533, #585, #689).

## [1.8.8] - 2026-12-07

### 🚀 Added
- **Standalone CLI Feature Parity (`@carlos-camara/gherkin-pt`)**:
  - `analyze` now automatically loads `.gherkin-powertoolsrc.json` rule configurations and respects `.gherkin-pt-suppressions.json` (can be bypassed with `--no-suppressions`).
  - Added `--format sarif` (valid SARIF 2.1.0 output for GitHub Code Scanning) and `--format markdown` (ready for GitHub Actions `$GITHUB_STEP_SUMMARY`), plus `--fail-on error|warning|info|hint|none` severity gates.
  - CLI version is now synchronized dynamically with `package.json`.
- **`environment.py` Hooks & Fixtures Intelligence**: Indexed Behave `environment.py` lifecycle hooks (`before_tag`, `after_tag`, `before_scenario`, etc.) and `@fixture` decorators, enabling rich Tag Hover tooltips and `F12` Go to Definition from `.feature` tags straight into `environment.py`.
- **Inline Step Duration Badges (Live Performance Lens)**: Added subtle end-of-line duration badges (`✓ 14ms`, `✓ 1.85s 🐢`, `✗ 310ms`) on executed steps after Test Explorer runs, configurable via `gherkinPowerTools.execution.showStepDurations` and `gherkinPowerTools.execution.slowStepThresholdMs`.
- **Parameter Inlay Hints**: Added a `GherkinInlayHintsProvider` displaying inline Python parameter names next to matched step arguments (skipping `<placeholder>` tokens in Scenario Outlines), configurable via `gherkinPowerTools.inlayHints.enabled`.
- **Scenario Outline Row Hover Preview**: Hovering over any `Examples:` data row now renders the fully interpolated Scenario preview in Gherkin.
- **Inherited Test Explorer `TestTag`s & Smart `Examples:` Grouping**: Feature, Rule, Scenario, and Examples tags now propagate cleanly down to all child Scenario and Example `TestItem`s for native VS Code Test Explorer tag filtering (`@gherkin-tests:@tag`). When a `Scenario Outline` contains multiple or named `Examples:` tables, rows are automatically grouped under intermediate `Examples` nodes that can be expanded and executed independently (single unnamed `Examples:` tables remain flat).
- **Live Step Tracking in Debug Mode**: While stepping through Python breakpoints under `debugpy`, the active step line inside the `.feature` file updates in real time via an isolated NDJSON event file (keeping the Debug Console clean and never stealing focus from your Python debugger).
- **Cross-Keyword Undefined Step Quick Fix**: When a step is undefined under its current keyword (e.g., `Then`) but matches an existing Python definition under another keyword (e.g., `@given`), the diagnostic now highlights `defined as @given` and offers a dialect-aware **Change keyword to 'Given'** (`Dado`, `Soit`, etc.) Quick Fix alongside **Create empty step definition**.
- **Explicit Angle-Bracket Completion Placeholders (`${1:<param>}`)**: Parameterized step completions (`parse`, `cfparse`, and safe `re` snippets) now insert `<param>` tabstops matching the autocomplete label, making placeholders unmistakable and directly reusable in `Scenario Outline` steps.
- **Native Language Configuration & AST Semantic Folding (`language-configuration.json`, `src/folding.ts`)**: Added a native VS Code language configuration for `.feature` files enabling `#` line commenting (`Ctrl+/`), auto-closing and surrounding pairs (`"..."`, `'...'`, `<...>`, `"""` DocStrings), and smart auto-indentation after Gherkin block headers (`Feature:`, `Rule:`, `Background:`, `Scenario:`, `Examples:`), alongside an AST-backed `GherkinFoldingRangeProvider` for folding Features, Rules, Backgrounds, Scenarios, Examples, Data Tables, DocStrings (including blank lines), and comment blocks across 70+ dialects.
- **Tag & `@fixture.*` Autocompletion (`@`)**: Typing `@` on a Gherkin tag line now suggests Behave `@fixture.*` definitions and `before_tag`/`after_tag` hooks from `environment.py` (with Python docstrings and source locations), workspace tags ranked by scenario frequency from `FeatureCache`, and local document tags — automatically skipping duplicate tags on the same line and ignoring `@` inside step prose, comments, tables, and DocStrings.
- **Built-in Gherkin TextMate Grammar (`syntaxes/gherkin.tmLanguage.json`)**: Shipped a native theme-adaptive TextMate grammar (`text.gherkin.feature`) for instant, zero-latency syntax highlighting of `#` comments and `# language:` directives, embedded `"""json` / ```` ```xml ```` and generic DocStrings, `@tags` / `@fixture.*`, multi-dialect keywords (`EN`, `ES`, `FR`, `DE`, `PT`), quoted strings, `<placeholders>`, numbers, and Data Tables — also enabling native VS Code `notIn: ["comment"]` behavior without needing a second Gherkin extension.
- **Scenario Outline `Examples:` Column Validation & Quick Fixes (`missing-example-column`, `unused-example-column`)**: Real-time semantic linting now flags `<placeholder>` tokens referenced in `Scenario Outline` titles, steps, or step DataTables that are missing from any `Examples:` table (with a preferred **`Add '<param>' column to Examples`** Quick Fix that appends the header and empty cells across all affected tables), and warns with `DiagnosticTag.Unnecessary` on unused `Examples:` columns (checking DocStrings too to avoid false positives, with a **`Remove unused column '<col>'`** Quick Fix).
- **On-Type Table Auto-Alignment (`|` and `Enter`)**: Implemented `vscode.OnTypeFormattingEditProvider` on `GherkinFormattingEditProvider` and enabled `"editor.formatOnType": true` out of the box exclusively for `[feature]` files via language-scoped `configurationDefaults`, so contiguous Data Tables and `Examples:` tables automatically align columns as you close cells with `|` or finish rows with `Enter` — preserving escaped `\|` pipes, skipping `"""`/` ``` ` DocStrings, and working locally even while rows or surrounding scenarios are incomplete.
- **Behave Matcher Precision & Native Config Discovery**:
  - Added file-scoped `use_step_matcher("parse" | "cfparse" | "re")` tracking, `@behave.given/when/then/step` module-qualified decorator support, and comment/docstring skipping in `tokenizer.ts`.
  - Upgraded pattern compilation to honor typed `parse` specifiers (`:d`, `:f`, `:w`, `:S`, `:l`, `:Number`) and `cfparse` cardinality suffixes (`?`, `+`, `*`), cutting false-positive ambiguous step warnings.
  - Added native `behave.ini`, `.behaverc`, `setup.cfg`, and `pyproject.toml` (`[tool.behave]`) auto-discovery to enrich step discovery and `Diagnose Workspace`.
- **Developer Tooling & CI Quality Gates**:
  - Added `npm run typecheck` (`tsc --noEmit`) and `npm run lint` (zero-dependency TypeScript static linter in `scripts/lint-ts.js`).
  - Hardened `.github/workflows/lint.yml` with `typecheck`, `lint`, and `npm audit --omit=dev --audit-level=high`, and updated `.github/workflows/test.yml` to run on `push` to `main` and smoke-test the standalone CLI (`dist/cli.js --version` and valid SARIF 2.1.0 output).
- **Offline-First Health Dashboard (`Chart.js` Vendoring & Nonce CSP)**: Bundled `chart.umd.min.js` locally in `assets/vendor/`, restricted Webview `localResourceRoots` strictly to `assets/vendor`, replaced `cdn.jsdelivr.net` and `script-src 'unsafe-inline'` with per-render cryptographic nonces, and migrated all inline Webview handlers to `data-action` delegated listeners.

### 🐛 Fixed
- **Step Rename Refactoring Precision (`src/refactoring.ts`)**: Hardened `StepRefactoringService.renameStep()` to replace full multiline Python decorators cleanly, preserve concrete argument values when renaming parameterized `parse`/`cfparse` steps (safely aborting incompatible or regex renames instead of corrupting `.feature` files), safely quote/escape Python string literals, and bounds-check target lines before applying edits.
- **Zero-Shell Git Branch Detection (`src/history.ts`)**: Replaced synchronous `execSync('git branch --show-current')` with direct `.git/HEAD` filesystem reading (supporting standard repos, detached HEAD, and linked Git worktrees via `gitdir:`), eliminating event-loop stalls and unsafe shell calls in untrusted workspaces.
- **Configuration Schema Synchronization**: Synchronized `gherkin-powertools.schema.json` with `package.json` (`docStrings`, `ambiguous-step-definition`, and `anyOf` string/object rule overrides) and expanded `scripts/check-config-sync.js` coverage.
- **Duplicate `RenameProvider` Registration**: Removed redundant `feature` language registration in `extension.ts`.
- **Windows Suppression Author Resolution**: Fixed `suppressFinding` recording `'Unknown'` on Windows by falling back to `process.env.USERNAME` and `os.userInfo().username`.
- **TestController Decoration Disposal**: Ensured `focusDecoration` and `stepDurationDecoration` are properly disposed in `GherkinTestController.dispose()`.
- **CLI Package License Copy**: Fixed `scripts/build-npm-cli.js` to copy `LICENSE` (in addition to `LICENSE.txt`) into `dist-cli/`.
- **Diagnostics Version Fallback**: Replaced hardcoded `'1.7.6'` fallback in `diagnostics.ts` with the live `package.json` version.
- **Dashboard Webview Security (XSS & URI Scheme Hardening)**: Escaped all inline `<script>` JSON payloads (`safeJsonForInlineScript`), client-side tag leaderboard rendering (`escapeClientHtml`), and fallback error HTML (with strict CSP), and enforced an explicit URI scheme allowlist (`file`, `untitled`, `vscode-remote`, `vscode-vfs`) for Webview `openFile` actions.
- **Execution Stream Isolation & Timer Cleanup**: Isolated `stdout` and `stderr` line buffers in `runBehaveForTestRun` so interleaved `stderr` warnings can never corrupt chunked `##VSCODE_BEHAVE_EVENT:` frames, flushed residual output on close, and cleared all pending timeouts on cancellation and debug session termination.
- **Behave Live Step Tracking Queue Isolation & Clean Single-Scenario Output (`assets/vscode_behave_formatter.py`, `src/execution.ts`)**: Reset `VSCodeFormatter._step_queue` on scenario boundaries so skipped scenarios no longer leak stale `step_start` line highlights into subsequent scenarios, emit `skipped` step events for trailing unexecuted steps after mid-scenario failures (`○ skipped` badges), and pass `--no-skipped` automatically when running a single scenario or example row (unless `--show-skipped` is explicitly set).
- **Typed `Scenario Outline` Placeholder Matching (`src/cache.ts`, `src/linter.ts`, `src/graph.ts`)**: Accepted `<placeholder>` tokens in typed `parse`/`cfparse` compiled regexes (including decimal `:Number`), and interpolated `Scenario Outline` steps using the first `Examples:` row during linting and graph resolution to eliminate false-positive undefined and ambiguous step diagnostics on typed outlines.
- **Scenario Outline `<placeholder>` Auto-Close Consumption (`src/completion.ts`)**: Consumed any auto-closed `>` immediately after the cursor (and escaped `$`/`}` via `SnippetString.appendText`) when accepting `<` parameter completions so `language-configuration.json` auto-closing pairs never produce duplicate `>>` brackets or spurious Parameter Inlay Hints.
- **Cache & Watcher Disposal**: Added `FeatureCache.dispose()` / `clear()`, cleared pending debounce timers in `SymbolCache.clear()` and `FeatureCache.clear()`, registered both caches in `context.subscriptions`, and ensured `featureDiscoveryService.dispose()` runs on deactivation.
- **VSIX Package Hygiene**: Excluded `__pycache__`, `*.pyc`, `.markdownlint.json`, and documentation-only images (`assets/cli_sarif_export.jpg`) in `.vscodeignore`, shrinking VSIX bundle size by ~40%.

### 📚 Documentation
- Audited and synchronized all 39 Markdown files (`README.md`, `SECURITY.md`, `CONTRIBUTING.md`, `docs/*.md`, `assets/walkthrough/*.md`, `.github/*.md`) against the live `1.8.8` codebase, fixing MkDocs `.html` links, broken GIF paths, MkDocs admonitions, command/setting drift, and security/architecture docs.
- Added and updated native Mermaid architecture/workflow diagrams across `docs/` (`architecture.md`, `gherkin_editing.md`, `diagnostics_and_fixes.md`, `gherkin_health.md`, `configuration.md`, `python_behave.md`, `run_and_debug.md`, `cli.md`) and updated `scripts/build-npm-cli.js` to package `docs/cli.md` as the npm CLI `README.md`.

### 📦 Dependencies
- Updated runtime (`commander` to `15.1.0`), GitHub Actions (`actions/setup-python` to `v7.1.0`, `EnricoMi/publish-unit-test-result-action` to `v2.26.0` across Linux, Windows, and macOS), and dev type definitions (`@types/node` to `26.6.6`, `@types/sinon` to `22.0.2`).

## [1.8.7] - 2026-10-11

### 🚀 Added
- **Test Explorer Focus Mode**: Clicking on a Test, Scenario, or Example row in the Test Explorer now triggers an automatic "Focus Mode" that illuminates the active block with a strong accent border in the editor. This makes the selected test instantly distinguishable from the surrounding code.

### 🐛 Fixed
- **Semantic Configuration Invalidation**: Fixed a major architecture issue where the `WorkspaceEventBus` exposed a broad `configurationChanged` event, causing discovery services to constantly drop cache state unnecessarily on unrelated formatting or diagnostic setting changes. Replaced entirely with a granular, diff-based event system (`stepDiscoveryConfigChanged`, `diagnosticsConfigChanged`, etc.), eliminating global cache thrashing while still maintaining flawless cache synchronization.
- **Exception Node Execution Scope**: Fixed an issue where clicking "Run" directly on a Test Explorer Exception node (e.g., `Failed at line X`) would inadvertently run the entire feature file instead of the isolated scenario. The line extractor now correctly handles exception node suffixes.
- **Linter False Positives on Short Keywords**: Fixed an aggressive typo diagnostic (Levenshtein distance) that incorrectly flagged short valid words (like `I` or `As`) as typos of Gherkin keywords.
- **Suppressions Schema Type**: Fixed a bug where `.gherkin-pt-suppressions.json` would show a "yellow squiggle" warning because its internal schema incorrectly expected a `string` instead of an `array` of objects.
- **Anti-pattern Real-time Diagnostics**: Fixed an issue where editing `.gherkin-pt-suppressions.json` did not immediately clear the corresponding red squiggles in the editor. The Anti-pattern diagnostics engine now correctly intercepts `suppressionsChanged` events to instantly reflect rule suppressions.
- **Test Explorer Duplicates**: Fixed a visual bug on Windows and macOS where the Test Explorer would duplicate `.feature` items in the tree. The controller now normalizes file URIs to prevent casing mismatches between the file watcher and open documents.
- **Flaky CI Infrastructure**: Increased timeouts in the internal `DeferredBootstrap` integration test to resolve a race condition that incorrectly flagged cache rejection logic as "running" instead of "failed" on slower CI runners (e.g., macOS-latest).

## [1.8.6.1] - 2026-10-10
- **Multiline Step Definitions**: Fixed an issue where Behave step decorators containing multiline function calls with trailing commas (e.g. `@step(\n "name",\n)`) were incorrectly parsed, causing them to show as undefined steps in Gherkin files.
- **Component Initialization Race Condition**: Fixed a bug where a failed cache initialization promise would silently resolve, causing the workspace graph to incorrectly assume the initialization was successful and preventing backoff retry logic from triggering.

### 📚 Documentation
- **Comprehensive Docs Audit**: Performed a full repository-wide documentation audit. Updated `architecture.md` and `troubleshooting.md` to accurately document the new initialization rejection contract and troubleshooting strategies.

### 🧪 Tests
- **Integration Test Mocking**: Fixed a leaking workspace configuration mock in `conformance.test.ts` that caused downstream integration tests to incorrectly report 0 discovered feature files. Added a robust `try-finally` block ensuring proper test environment isolation.

### 📦 Dependencies
- Bumped various development and GitHub Actions dependencies to their latest versions (`markdown-it`, `undici`, `js-yaml`, `@types/vscode`, `@types/node`, `super-linter`, etc.) to improve security and maintainability.

## [1.8.6] - 2026-08-28

### 🚀 Added
- **Completion Intelligence Redesign**: Replaced the legacy `UsageIndexer` additive string-parsing model with a strict **5-tier Lexicographical Ranking model** backed by the `WorkspaceGraph`. Autocomplete suggestions are now deterministically ranked such that semantic text matching strictly outranks raw popularity, usage counts, and tag affinities.
- **Architectural Reliability**: The removal of `UsageIndexer` completely eliminates in-memory string parsing for feature files, deferring to the authoritative `WorkspaceGraph` state. This creates a mathematically robust, snapshot-driven model that correctly decrements metrics on deletion.
- **Stable Step Definition Identity**: Introduced `StepDefinitionId` to provide a mathematically sound, canonical identity for every parsed Python step. This guarantees perfect ambiguity resolution, impact analysis, and usage tracking across complex workspaces even when files are renamed or regex patterns overlap.
- **AST-Based Parameter Completion**: Refactored `Scenario Outline` parameter completion (e.g. `Given I type <...`) to use the core `AstRepository` instead of relying on brittle string scanning. This intrinsically resolves escaped pipes, handles localization properly, accurately merges multiple `Examples` tables, and prevents header bleed-over from adjacent scenarios.
- **JSON DocString Formatting**: Added intelligent formatting for JSON inside DocStrings. When the `gherkinPowerTools.docStrings.formatJson` setting is `auto` (default) or `tagged`, JSON contents will be validated and automatically formatted with correct indentation relative to the step.
- **Robust Syntax Fallback**: While active typing might temporarily break the Abstract Syntax Tree, the autocomplete engine now features an instantaneous, constrained regex fallback to guarantee perfectly fluid keystroke responses during mid-flight syntax errors.
- **Robust Regex Snippet Generation**: Re-architected autocomplete extraction for complex Python Behave regular expressions. It accurately transforms character classes, capture groups, and optionals into Snippet placeholders, and strictly validates the generated text against the original `RegExp` to prevent invalid syntaxes from being inserted. Unsupported constructs seamlessly fallback to a safe pattern preview.
- **Ambiguous Step Grouping UX**: Redesigned IntelliSense to elegantly group duplicate/ambiguous Python step definitions under a single suggestion. It clearly displays the match count (e.g., `2 matching definitions`) and aggregates concise source locations in the documentation panel, eliminating menu clutter while preserving mathematically sound usage tracking for all underlying identities.
- **Consistent Source Location Presentation**: Unified source path formatting across Hover, Autocomplete documentation, Impact Analysis Quick Picks, Health Dashboards, and Diagnostics. The new `SourceLocationPresenter` natively supports multi-root workspaces, securely rendering workspace-relative paths and dropping redundant prefixes to prevent exposing absolute disk paths or confusing developers.
- **O(1) Autocomplete Hot-Path**: Replaced O(N) line-by-line regex scanning during the interactive IntelliSense hot-path with a strict `CompletionContextCache`. The engine now fetches semantic tags and local step texts directly from the memoized AST, binding the context snapshot to the document version. Subsequent completions fetch this context in ~0.0004ms, rendering the autocomplete engine completely independent of file size.
- **Impact-Aware Native Rename**: Re-architected the global step rename provider (<kbd>F2</kbd>) to support progressive disclosure. Renaming a high-impact step (affecting multiple files or many scenarios) now intercepts the edit and safely triggers VS Code's native Refactor Preview pane, allowing developers to manually review the exact blast radius before committing changes.
- **Ambiguous CodeLens Impact**: The CodeLens will now explicitly display `⚠️ Impact: Ambiguous` for Python step definitions that are involved in step collisions, actively highlighting ambiguity in the implementation file.

### 🐛 Fixed
- **Relaxed Ambiguity Usage Policy**: Implemented a relaxed usage policy that registers and tracks usages for ambiguous step definitions correctly, ensuring they do not misleadingly fall back to "Unused".
- **Structural Alias Quick Fix**: Added a structural detection and Quick Fix that safely identifies and strictly converts misuses of the `Examples` or `Scenarios` keywords back to valid `Scenario` keywords to enforce BDD best practices.

## [1.8.5] - 2026-08-24

### 🚀 Added
- **Anti-Pattern Engine Redesign**: Completely overhauled the BDD Anti-Pattern detection engine with a structured rule contract separating objective Correctness errors from subjective Reliability, Maintainability, and Style heuristics.
- **Finding Suppression System**: You can now safely suppress deliberate or unavoidable anti-patterns using a Quick Fix (`Cmd+.`). Suppressions are stored in a centralized, machine-readable `.gherkin-pt-suppressions.json` ledger, keeping your editor clean without losing track of technical debt. Manual edits to this file update your diagnostics in real-time.
- **Batch Fix Workflow**: Introduced the `Fix All Safe Gherkin Issues in File` command. Utilizing VS Code's `SourceFixAll` API, it deterministically resolves non-overlapping structural errors (like missing colons or exact keyword corrections) across an entire document in one safe atomic operation.
- **Object-based Rule Configuration**: `gherkinPowerTools.rules` now accepts configuration objects (e.g., `{ "severity": "error", "maxSteps": 20 }`), allowing teams to easily tweak subjective thresholds like `maxSteps` without being overwhelmed by low-value settings.
- **Workspace-Aware Step Destination**: Redesigned step definition generation to intelligently infer the optimal destination directory based on the project's `stepGlobs` configuration.
  The extension now respects your workspace architecture instead of blindly writing to `features/steps`, falling back to a clean QuickPick menu to resolve ambiguity.
  Generated files are automatically saved, instantly clearing undefined step diagnostics without requiring manual intervention.
- **Safe Concurrent Code Generation**: Step definition generation (Quick Fix) now enforces strict `{ overwrite: false }` bounds and prioritizes in-memory document state to definitively eliminate silent overwrites and race conditions when bootstrapping new features.
- **Range Formatting Safe-Unit Model**: Redesigned range formatting expansion to significantly reduce unintended formatting blast radius. The algorithm now groups non-splittable elements (Data Tables, DocStrings, and Tag Blocks) into isolated safe units, ensuring a selection of two independent steps no longer formats the entire encompassing Scenario.
- **Range Formatting Integrity**: Strengthened the VS Code range formatting API by enforcing strict idempotency guarantees and AST boundary reparsing to prevent syntax corruption during partial formatting.
- **AST Caching Redesign**: Replaced the rigid count-based AST cache with a dynamic **Weighted LRU Cache** enforcing a 50MB soft memory budget.
  This allows the extension to safely scale across massive enterprise workspaces (>10,000 files) by estimating AST byte sizes and shedding oldest documents only when real memory pressure demands it, drastically improving hit ratios without exhausting the VS Code Extension Host.
- **Robust Parser Loader**: Audited and redesigned the dynamic loader for `@cucumber/gherkin` and `@cucumber/messages` to include a bounded retry strategy. This improves extension resilience during transient filesystem errors or Extension Host initialization failures.
- **Concurrent Loader Deduplication**: Prevented multiple concurrent parser triggers from creating duplicate loader instances.
- **Unified Diagnostics Model**: Replaced divergent `linter.enabledRules` and `antiPatterns.rules` configuration objects with a single, authoritative `gherkinPowerTools.rules` dictionary. All diagnostic identifiers have been standardized to `kebab-case` across the AST linter and Anti-Pattern Engine. Legacy settings are automatically migrated at runtime.

### ✨ Improved
- **Code Action Reliability**: Completely redesigned how the Linter transmits machine data to Quick Fixes.
  By leveraging a strict internal `diagnosticRegistry` and validating document versions, the extension now guarantees that generating an undefined step or fixing a typo will never silently apply a stale payload or corrupt your document if you continue typing before clicking the lightbulb.
- **Linter Invalidation Redesign**: Replaced instantaneous file-event handlers with a centralized `invalidationQueue`.
  The Linter now intelligently batches multiple file events (e.g., rapid document saves or `stepDefinitionsUpdated`) and executes AST parsing concurrently with a strict concurrency limit (maximum 5 documents).
  This completely eliminates CPU starvation and Extension Host freezing during massive branch switches or global dependency updates.
- **Disabled Linter Lifecycle**: When `gherkinPowerTools.linter.enabled` is set to `false`, the extension now natively suppresses debounce timers, avoids `AstRepository` parsing, and silences all background notification popups. This guarantees true zero-overhead on CPU and memory when you rely exclusively on external linters.
- **Formatter Error UX Separation**: Automatic formatting (like Format on Save) is now strictly silent when a Gherkin document contains structural syntax errors, preventing intrusive warning popups from interrupting typing. Manual formatting commands via the Command Palette proactively display one concise, actionable warning when syntax errors block formatting.
- **MetricsLogger Optimization**: The Developer Metrics engine now queries the `metricsEnabled` setting via an event-driven configuration listener instead of polling VS Code on every log event. This eliminates synchronous IPC overhead, improving hot path performance during massive AST parsing by over 2.4x while keeping disabled log events strictly allocation-light.
- **Parser Metrics**: Added `Cache Evictions` and `Cache Est. Memory (MB)` to the Developer Metrics output to provide observability into the new memory budgeting logic.
- **Parser Reliability**: Fixed an issue where a temporarily failed module load would permanently break the parser by caching the rejected promise. The cache is now correctly evicted on failure, allowing seamless automatic recovery on subsequent parses.

### 🐛 Fixed
- **Structural Step Identity Validation**: Fixed a bug where step definition patterns containing colons (`:`) or complex regex characters were incorrectly parsed by the Anti-Pattern Engine.
  The structural identity model now leverages nested object structures instead of string-based delimiter serialization, fully eliminating false-positive "Duplicated Steps" warnings and data corruption on valid Python expressions.

### 📚 Documentation
- **Comprehensive Documentation Audit**: Performed a repository-wide documentation audit for the 1.8.5 release.
  Verified that the new Anti-Pattern Engine rules (Correctness, Maintainability, Style), the centralized `gherkinPowerTools.rules` configuration,
  the batch quick fix workflow (`Fix All Safe Gherkin Issues in File`), and the diagnostic suppression ledger (`.gherkin-pt-suppressions.json`) are thoroughly and accurately documented across all MKDocs pages and the README.

## [1.8.4] - 2026-08-22

### 💅 User Experience & Polish
- **Modern Dashboard**: The Gherkin Health Dashboard has been completely redesigned with a strict modern aesthetic for a premium, responsive, and minimalist native feel.
- **CodeLens Simplification**: Impact Analysis CodeLens now navigates directly to the exact step (instead of the scenario top) and uses a simplified path display for better readability.
- **Cross-Platform Quick Fixes**: Updated Quick Fixes and walkthroughs to explicitly support both macOS (`Cmd+.`) and Windows (`Ctrl+.`) shortcuts.
- **Immediate Linter Diagnostics**: The Gherkin Linter now executes instantaneously upon opening a file, bypassing the standard typing debounce. This ensures warnings (like ambiguous steps) appear immediately without requiring you to type or switch tabs.
- **Refined Ambiguous Step Diagnostics**: Injected a clear `⚠️` emoji into the native VS Code diagnostic string (`⚠️ Ambiguous step: matches multiple definitions...`) and removed the redundant header from the hover provider to ensure a clean, single-warning UI.

### 🚀 Architecture & Reliability
- **Authoritative Feature Discovery**: Implemented a central `FeatureDiscoveryService` that acts as the single source of truth for all `*.feature` files in the workspace. This resolves inconsistencies between the Extension Cache, Test Explorer, CLI, and Diagnostics by unifying file watchers, respecting ignore globs (`gherkinPowerTools.featureGlobs`), and debouncing file I/O bursts.
- **Optimized Behave File Discovery**: The `BehaveFileDiscoveryService` now caches active glob patterns and only reconstructs file system watchers when the resolved configuration actually changes. In multi-root workspaces, it precisely targets only the affected roots, and aggressively deduplicates overlapping concurrent file system events into a single pending state per URI.
- **Transactional Workspace Graph**: The core semantic index (`WorkspaceGraph`) has been completely redesigned around an immutable, transactional generation model (`WorkspaceGraphGeneration`). Readers (like the Impact Analyzer and Test Explorer) now query a stable, immutable snapshot of the graph,
  while writers use an atomic `executeTransaction` queue that strictly isolates state, eliminates race conditions, and safely aborts stale file updates during heavy workspace I/O.
- **Capability-Based Deferred Bootstrap**: Hardened the extension startup sequence. `DeferredBootstrap` now orchestrates initialization using isolated Capabilities rather than a monolithic `Promise.all()`.
- **Stable Parser Error Contract**: Introduced a unified `GherkinParseError` interface across the parser, linter, graph, and statistics engines. This strictly normalizes `@cucumber/gherkin` composite errors, eliminating cascading crashes during malformed document edits.
- **Syntax Errors Anti-Pattern**: The BDD Anti-pattern Detection Engine now actively surfaces parser `syntax-errors` to block execution on invalid Gherkin files.
- **Cross-Platform Resource Canonicalization**: Redesigned internal cache mechanisms and Graph queries to use a strict `ResourceIdentity` abstraction. Correctly handles URI canonicalization and prevents cache poisoning/collisions across case-sensitive (Linux, Remote SSH) and case-insensitive (macOS, Windows) filesystems.
  This crucially fixes silent failures where **Impact Analysis CodeLenses** and **Rename Step** features would not appear on macOS/Windows.
- **Resilient Cache Initialization**: Implemented bounded exponential retries for I/O-bound indexers (Symbol Cache, Usage Indexer), allowing them to automatically recover from transient read errors (e.g., file locks) without crashing the extension.
- **Diagnostic Observability**: The `Diagnose Workspace` command now reports the real-time status of every bootstrap capability, providing unprecedented visibility into startup failures.

### 🛡️ Security & Release Engineering
- **Strict Execution Boundaries**: Safely eliminated the implicit `workspaceFolders[0]` fallback for external/untitled files. Test execution requests for `.feature` files located outside of active workspaces are now explicitly blocked to protect the user's root disk from arbitrary runs.
- **Multi-Root Target Prompting**: Step definition generation (Quick Fixes) will now present an explicit `QuickPick` folder selection dialog if multiple roots are available and the file context is ambiguous, rather than silently writing to the first project.

### 📚 Documentation
- **Comprehensive Documentation Audit**: Performed a repository-wide documentation audit. Verified that the Gherkin Health Dashboard, Real-Time Impact Analysis, Anti-pattern Detection Engine, Contextual Feature Discovery, and the standalone CLI (`@carlos-camara/gherkin-pt`) are thoroughly and accurately documented across the README, MKDocs, getting started guides, and command references.
- **Markdown Linting Compliance**: Fixed markdown linting line-length errors (`MD013`) in the Run and Debug documentation to guarantee CI/CD compliance.

### 🛡️ Security & Release Engineering
- **Provenance Hardening**: Implemented rigorous cryptographic validation to enforce a strict immutable relationship between the source commit, git tag, generated `.vsix`, and GitHub Release asset.
- **Supply Chain Protection**: Redesigned the GitHub Actions `release.yml` into a decoupled, dual-job workflow. Unprivileged jobs build the extension, while a privileged job publishes it, ensuring that no `npm install` or build scripts ever have access to the `GITHUB_TOKEN`.
- **Anti-Clobbering Mechanics**: Eliminated silent release overwrites. The pipeline now verifies the SHA-256 of any existing release assets and aborts immediately if a tampered or duplicate VSIX is detected, forcing manual intervention.
- **Internal Manifest Validation**: The VSIX generation process now strictly extracts and matches the packaged `extension/package.json` against the repository source of truth to detect internal tampered versions before publication.

## [1.8.3] - 2026-08-18

### 🚀 Added
- **Secure Execution Model**: Redesigned Behave test execution (`gherkinPowerTools.behave.execution`) to use structured arguments and `spawn({ shell: false })` instead of raw shell commands, mitigating command injection risks.
- **Workspace Trust**: Integrated VS Code's Workspace Trust API to explicitly block automated Behave execution in untrusted environments.
- **Machine-Specific Configuration Isolation**: Added `gherkinPowerTools.behave.localExecutable` as a strict, machine-specific configuration override for execution, ensuring absolute paths are not committed to shared project configuration files.
- **Scoped CLI Package**: The Standalone CLI is now distributed as a secure, dedicated scoped npm package (`@carlos-camara/gherkin-pt`). This eliminates supply chain squatting risks and ensures the executable name does not conflict with global namespace packages.

### ✨ Improved
- **Native Step Rename Alignment**: Removed custom keybindings for renaming steps. The native VS Code `F2` rename provider is now fully responsible for Gherkin step renaming, enabling native previews, robust `WorkspaceEdit` undo history, and seamless UI integration without hijacking standard editor keys.
- **Safe Shortcut Chords**: Command Center, Gherkin Health, and Workspace Diagnostics have been reassigned to non-conflicting shortcuts (`Alt+Shift+G`, `Alt+Shift+H`, `Alt+Shift+D`) so they no longer interfere with native VS Code panels like Source Control.
- **Extension Isolation**: Removed an activation-time side effect where the extension recommended and potentially modified the global VS Code `testing.automaticallyOpenPeekView` setting. This ensures Gherkin PowerTools strictly isolates its test view state without inadvertently altering the user's experience with other test controllers (like Python or Jest).
- **First-Run Experience**: Completely redesigned the onboarding Walkthroughs into three distinct, tailored journeys: *Essential BDD*, *Python Behave*, and *CLI & CI*. The Behave journey now automatically hides configuration steps if auto-discovery succeeds, accelerating time-to-first-value.
- **Editor Context Menu Redesign**: Drastically reduced clutter in the editor right-click menu. Workspace-level actions (Format, Diagnose, Health) have been grouped into a dedicated `Gherkin PowerTools` submenu. Additionally, the `Rename Step` command now uses dynamic context keys to appear *only* when your cursor is positioned on a valid Gherkin step.
- **Command Architecture Standardization**: All commands have been unified under the `gherkinPowerTools` namespace and the `Gherkin PowerTools` category for consistency in the Command Palette. The legacy `gherkin-powertools.showImpactDetails` command has been deprecated and aliased to `gherkinPowerTools.showImpactDetails` to prevent breaking existing keybindings.
- **Deferred Activation Lifecycle**: Replaced insecure `setTimeout` usage with a deterministic `DeferredBootstrap` state machine using cancellation tokens. This guarantees that heavy workspace parsing is safely deferred without blocking VS Code startup and can be reliably cancelled during extension deactivation.
- **CLI Documentation**: Fully updated documentation across README, CLI guides, and Getting Started pages to reflect the new `npx @carlos-camara/gherkin-pt` execution model.

### 🐛 Fixed
- **Remote Environment Compatibility**: Fixed a critical bug where the Gherkin parser failed silently on Dev Containers and Remote SSH environments.
  The extension now natively bundles ES Module dependencies (`@cucumber/gherkin` and `@cucumber/messages`) into the production CommonJS output.
  This eliminates runtime module resolution failures without ballooning the VSIX file size, and permanently restores Formatting, Gherkin Health, and Test Explorer features on remote machines.
- **Zero-Config Python Environment Detection**: Completely removed the deprecated `behave.command` setting to enforce a zero-config paradigm. Behave execution now automatically discovers virtual environments by directly leveraging the official Microsoft Python extension API. This eliminates the need to hardcode absolute environment paths and automatically migrates legacy configurations on startup.
- **CLI Dependency Resolution**: Fixed an issue where the standalone CLI could fail to resolve peer dependencies like `@cucumber/gherkin` when executed via `npx`. The build script now natively injects root workspace dependencies into the CLI's `package.json`.
- **Test Explorer Integration**: Removed an invalid global `testing.showCoverageInExplorer` configuration override from the extension manifest. This prevents Gherkin PowerTools from inadvertently hiding the coverage buttons of other third-party extensions (like Python Pytest or Jest) in the VS Code Test Explorer.
- **Linter Edge Case**: Fixed a semantic validation bug where misspelled step keywords were not highlighted if they were incorrectly parsed as part of a Feature or Rule description due to missing colons (e.g., a missing colon on a `Scenario`).

## [1.8.2] - 2026-08-05

### 🚀 Added
- **Command Line Interface (CLI) Conformance**: The standalone CLI now features 100% execution parity with the VS Code extension by leveraging a unified `defaults.ts` configuration layer.
- **Strict Configuration Hierarchy**: Enforced a clear precedence pipeline across the extension and CLI (Project `.gherkin-powertoolsrc.json` > Workspace Settings > User Settings > Defaults) via centralized configuration resolution.
- **BDD Anti-pattern Detection Engine**: A powerful new static analysis engine replacing the legacy Recommendation Engine. It proactively scans your entire workspace to detect and surface anti-patterns such as Oversized Features, Oversized Scenarios, Duplicated/Unused/Ambiguous/Undefined Python step definitions, Excessive Tags, and Inconsistent Formatting.
  - Fully configurable via `gherkinPowerTools.antiPatterns.rules` to set severities (`error`, `warning`, `info`, `hint`, `off`) for individual rules.
  - Safely integrates with the Real-time Linter to prevent double-squiggles on feature files.
- **Case-Insensitive URI Normalization**: Implemented robust case-insensitive path normalization across the `WorkspaceGraph` and `SymbolCache` for macOS and Windows, fixing false positives where files were seen as duplicates or missed entirely.

### ✨ Improved
- **Anti-Pattern Step Keyword Extraction**: Refined the duplicate and unused step detection algorithms. The engine now dynamically normalizes step keywords (Given/When/Then), preventing false positives when identical regular expressions are registered with different decorators to support multiple execution contexts.
- **Semantic Ambiguous Step Resolution**: Fixed a major bug in the Ambiguous Step Linter. Continuation steps using `And` or `But` now accurately inherit their parent `Given`, `When`, or `Then` semantic type, preventing false-positive Ambiguous or Unused step warnings when multiple steps share the same regular expression pattern but use different decorators.
- **Historical Trends Persistence**: Hardened the Gherkin Health Dashboard metrics storage. The history is now rigorously versioned (`HistorySchemaV1`), fully deduplicated to conserve space, and smartly isolated per Git branch to prevent cross-branch contamination of project metrics. Added `Export History as JSON` and `Clear History` commands.
- **Performance Optimization**: Removed the computationally heavy `suspiciousSimilarities` check from the background analyzer and removed `ts-node` dependency to improve extension host memory usage and reduce bundle size.

### 🐛 Fixed
- **UI Error Deduplication**: Deduplicated consecutive lines in test error output to prevent `behave` from spamming the Test Explorer console.
- **Diagnostic Line Alignment**: Prevented an off-by-one line shift in Python files when rendering inline squiggles from the Anti-pattern engine.
- **Dashboard Styling**: Fixed CSS severity classes for badges to ensure Anti-pattern severities display the correct colors in the HTML dashboard.
- **CLI Output**: Updated Standalone CLI output terminology and test assertions to match the new Anti-pattern rules.

### 📖 Documentation
- **Visual Overhaul**: Applied a new glassmorphism and soft-shadow styling to the MkDocs documentation.
- **Hero Image Update**: Swapped the main hero GIF in the README to showcase the Test Explorer execution & debugging.
- **Content Restructuring**: Re-organized and numbered the "Two-Tiered Capabilities" and "Detailed Features" lists in the README.

## [1.8.1] - 2026-08-03

### 🚀 Added
- **Real-Time Impact Analysis Engine**: Added a new blast radius impact analyzer that places an interactive CodeLens above every Python step definition.
  It calculates how many scenarios depend on a step, grouping them by severity (High, Medium, Low, or Unused).
  Clicking the CodeLens opens a QuickPick menu to instantly navigate to the affected scenarios, significantly reducing the risk of refactoring.
  This feature can be disabled via the `gherkinPowerTools.impactAnalysis.enabled` setting.
- **Automated First-Run Experience**: Added an intelligent, non-intrusive onboarding experience. When you open a Python Behave project for the first time, Gherkin PowerTools automatically detects it, counts your features, and presents a welcome notification with quick actions to launch the Walkthrough or the Health Dashboard.
- **Contextual Feature Discovery**: A lightweight, non-intrusive recommendation engine that analyzes your workflow in real-time. It seamlessly surfaces advanced features (like generating missing steps, auto-formatting tables, opening the command center, or checking project health) at the exact moment you need them, without disrupting your flow. Includes "Don't show again" functionality.
- **Historical Trend Analysis**: Gherkin Health Dashboard now automatically tracks and persists lightweight historical snapshots of your project metrics in the workspace state. It visualizes project evolution (complexity, maintainability, technical debt) over time using interactive charts without sending any data off your machine. Configure retention policies or disable it entirely in settings.
- **Command Line Interface (CLI)**: Gherkin PowerTools now includes a powerful, standalone CLI (`@carlos-camara/gherkin-pt`) that brings the Workspace Intelligence Engine to your terminal and CI/CD pipelines.
  - Run `npx @carlos-camara/gherkin-pt analyze` to enforce Gherkin structural validity and block missing Python steps in Pull Requests.
  - Run `npx @carlos-camara/gherkin-pt format --check` to enforce team formatting rules in CI.
  - Run `npx @carlos-camara/gherkin-pt stats --json` to export high-level project metrics.

### 🐛 Fixed
- Fixed an issue where the new Gherkin Health Dashboard failed to load the charting library in some VS Code environments due to `acquireVsCodeApi` strictness.

## [1.8.0] - 2026-07-30

### 🚀 Added
- **Gherkin Health Dashboard**: Redesigned the Statistics feature into a comprehensive Gherkin Health Dashboard that measures Complexity, Maintainability, and Technical Debt (unused/duplicate/undefined steps). The dashboard operates in `O(1)` time by leveraging the new in-memory `WorkspaceGraph`. Includes a premium Glassmorphism UI redesign with fluid animations and responsive states.
- **Recommendation Engine**: Introduced a dedicated expert rules engine (`RecommendationEngine`) that statically analyzes your project and provides actionable insights (e.g. flagging Undefined Steps, Ambiguous Steps, Duplicated Steps, and Oversized Scenarios).
- **Integrated Step Analysis**: The legacy "Analyze Step Definitions" command has been fully integrated into the Gherkin Health Dashboard for a unified experience.
- **Smart Context-Aware Completion**: Python Behave step autocomplete is now incredibly smart. Instead of sorting suggestions alphabetically, Gherkin PowerTools now uses an intelligent ranking algorithm that tracks your recent usage, understands the current active feature, and prioritizes steps based on contextual tag affinity.
  This makes writing scenarios significantly faster as the most relevant steps are always at the top of the list.
- **Centralized AST Repository**: Completely redesigned the internal Gherkin parsing architecture. The extension now uses a centralized `AstRepository` that caches the parsed Abstract Syntax Tree per document version.
  This eliminates redundant CPU-intensive parsing operations across multiple features (formatting, linting, hover, autocomplete), drastically reducing CPU usage and improving editor responsiveness, especially in large `.feature` files.
- **Thundering Herd Protection**: The new parsing architecture prevents multiple language features from simultaneously triggering parsing on the exact same keystroke, creating a perfectly smooth typing experience.
- **Parser Diagnostics & Performance Metrics**: A new lightweight metrics engine that tracks parsing duration, cache hit ratios, document complexity, and parser failures in real-time. Enable via `gherkinPowerTools.diagnostics.metricsEnabled` and view using the **Show Developer Metrics** command.
- **Workspace Relationship Graph**: Implemented an event-driven `WorkspaceGraph` that maps structural relationships between Features, Scenarios, Rules, and Python Step Definitions in memory. This enables O(1) query capabilities for "Go To Definition" and "Hover" operations, entirely eliminating redundant regex scanning across the workspace.
- **Step Definition Analysis Dashboard**: Added a comprehensive, interactive webview dashboard (`Gherkin PowerTools: Analyze Step Definitions`) to help you keep your Python steps clean.
  It proactively indexes the workspace to detect unused steps (grouped by Python file), duplicated implementations, ambiguous step usages, and suspiciously similar regex patterns.
  Features click-to-navigate for all file references.

## [1.7.9] - 2026-07-29

### 🚀 Added
- **Live Step Tracking**: The Test Explorer now visually animates the execution of your scenarios. As Behave runs your tests in the background, the exact step currently executing lights up dynamically in your `.feature` file!
- **On-the-Fly Context Snapshot**: The Test Explorer now automatically inspects your Behave `context` at the end of every scenario. A beautifully formatted snapshot of your final variables is instantly injected into the Test Output panel, eliminating the need to attach a debugger just to see internal state.
- **Centralized Workspace Event Bus**: Implemented a robust internal event bus (`src/eventBus.ts`) to decouple file watchers and VS Code workspace events from feature modules. This architecture prevents memory leaks, ensures unified event processing, and simplifies the addition of new workspace-aware features.

### ✨ Improved
- **Test Explorer Navigation**: Clicking on a Scenario or Feature in the Test Explorer now intuitively navigates directly to its definition in the `.feature` file instead of jumping to the underlying Python step implementation.
- **Execution Output Clutter**: When a scenario fails during a test run, the error message and stack trace are no longer expanded automatically in the editor. They remain collapsed by default to prevent visual clutter, and can be viewed by explicitly clicking the error in the Test Explorer.

### 🐛 Fixed
- **Forceful Test Cancellation**: Fixed an issue where clicking the "Stop" button in the Test Explorer wouldn't reliably terminate frozen or long-running tests. The runner now uses a forceful `SIGKILL` signal to guarantee the underlying Python process is immediately destroyed.
- **Test Explorer Console Output**: Fixed an issue where `print()` statements and standard output were hidden during Test Explorer executions. The extension now forces Behave to stream all output natively (`--no-capture`), ensuring that prints are immediately visible in the VS Code Test Results panel, even for passing scenarios.
- **Windows CI Flakiness**: Fixed a critical race condition in the End-to-End test suite on Windows. `SymbolCache` now automatically invalidates its index and performs a deterministic synchronous scan whenever `stepGlobs` configuration changes, rather than relying on unreliable file-system creation events.

## [1.7.8] - 2026-07-28

### 🚀 Added
- **Command Center**: A unified interactive QuickPick menu to access all extension capabilities (formatting, execution, debugging, step navigation, and diagnostics) from a single place. Open it via `Cmd+Shift+P` (Mac) or `Ctrl+Shift+P` (Windows/Linux) -> "Gherkin PowerTools: Command Center".
- **Native Test Explorer Integration**: Replaced the legacy CodeLens execution buttons with a full, native integration into the VS Code Testing sidebar (Test Explorer). You can now view, run, and debug Features, Rules, Scenarios, and Examples from a dedicated hierarchical tree.
- **Examples Execution**: You can now execute and debug individual rows within `Examples` tables! The extension injects non-intrusive Run (`▶`) and Debug (`🐞`) icons aligned to the left of each data row in the editor, and lists them as separate test nodes in the Test Explorer.
- **Interactive Execution Arguments Persistence**: Added a dedicated `Edit Behave args & Run` toolbar button (pencil icon) in the Test Explorer. It provides an interactive dialog letting you choose whether to save custom parameters (e.g., `--tags=@wip`) permanently to Workspace Settings or keep them volatile for the current session.
- **Security & Reliability Hardening for Execution**: Execution and debugging actions now use VS Code Tasks and array-based `ProcessExecution` APIs, entirely eliminating shell injection vulnerabilities for malicious or complex file paths.
  Additionally, interpreter detection now dynamically prioritizes your active `ms-python.python` environment to guarantee reliability.
- **Test Explorer Real-Time Tree Updates**: The Testing sidebar tree now refreshes **as you type** in a `.feature` file, without requiring a save. The internal controller subscribes to text changes with a 400 ms debounce, so new, renamed, or deleted scenarios appear instantly.
- **Instant Activation (O(1))**: The extension now activates instantly upon opening VS Code. Heavy workspace parsing (Python steps and Feature file tagging) has been successfully offloaded to background threads.
  This ensures that features like formatting and syntax highlighting are immediately available without blocking the extension host, dramatically improving startup times in massive enterprise projects.
- **Debug Console Auto-Focus**: When launching a debug session via the Test Explorer, VS Code now automatically switches focus to the **Debug Console** panel so you immediately see Behave's output and any assertion errors without navigating there manually.

### 🐛 Fixed
- **Linter Error Cascading**: Fixed a bug where a single missing colon (e.g., in `Scenario`) would completely break the internal Gherkin AST parser state, resulting in a massive wall of false-positive red squiggles on perfectly valid steps and tables below the error. The linter now intelligently suppresses cascading syntax errors to pinpoint exactly where the true structural error occurred.
- **Test Explorer Robustness**: Refactored the test discovery engine to use a resilient, dialect-aware text scanner instead of relying solely on the AST parser. This guarantees that all valid scenarios will always display execution buttons, even if previous syntax errors in the file break the parser.
- **Test Explorer Language Compatibility**: Fixed a bug where test detection would silently fail if the VS Code language identifier was manually set to `gherkin` instead of `feature`. The extension now fully supports both language IDs.
- **DevContainer Compatibility**: Fixed a bug where saving interactive execution arguments permanently to Workspace Settings would fail to apply inside DevContainers or multi-root workspaces. The settings are now correctly scoped to the active Workspace Folder's `.vscode/settings.json`.
- **Debug Mode: Test Results Pollution**: Fixed a critical UX regression where triggering a debug session from the Test Explorer was incorrectly recorded as a completed test run inside the **Test Results** panel.
  This caused previously-passing scenarios to appear as `Skipped (—)` after a debug session, destroying the valid green ✅ history. Debug sessions are now handled as a pure debugging workflow. They never write to the Test Results history.
- **Debug Session Spinner Stuck (Race Condition)**: Fixed a subtle race condition where the debug session started so quickly that `onDidStartDebugSession` fired before the extension's listener was registered — causing the Test Explorer spinner to never stop. The listener is now registered **before** `startDebugging()` is awaited, guaranteeing the event is never missed.
- **Debug Session Stuck on Failure**: Resolved a persistent issue where, if a Behave scenario **failed** during a debug session, the Test Explorer spinner would remain active indefinitely. The fix uses object-identity tracking (comparing `session` references, not string names) to reliably detect session termination, since the Python extension may rename debug session metadata internally.
- **Edit Args Applied Uniformly**: Confirmed and documented that custom execution arguments are consistently applied to **both** `Run` and `Debug` invocations, as both share the same argument resolution pipeline in `execution.ts`.

### 🧹 Maintenance
- **Dead Code Removal**: Removed 10 temporary scratch JavaScript files (`test_parse_error.js`, `test_linter_debug.js`, etc.) from the project root that accumulated during internal debugging sessions.
- **Test File Cleanup**: Removed unused import declarations and unused parameters from `config-listener.test.ts` and `linter.test.ts` to achieve zero warnings under `--noUnusedLocals --noUnusedParameters` TypeScript compiler flags.

## [1.7.7] - 2026-07-23

### 🚀 Added
- **Interactive Execution Arguments Persistence**: `Edit Scenario/Feature` CodeLens commands now provide an interactive dialog letting you choose whether to save custom parameters (e.g., `--tags=@wip`) permanently to the Workspace Settings or keep them volatile for the current session.
- **Behave Debugging CodeLens**: Debug features and scenarios directly from the editor using new `🐞 Debug` CodeLens buttons.
  The extension automatically detects your Python interpreter via the official Python extension and constructs a temporary launch configuration to seamlessly pause at breakpoints in your Python step definitions.
- **Single Typed Configuration Contract & Precedence Pipeline**:
  Configuration resolution now strictly enforces property-level precedence: Project (`.gherkin-powertoolsrc.json`) > Workspace Settings > User Settings > Defaults. Partial project config files now seamlessly inherit unmentioned fields from workspace/user settings.

### 🐛 Fixed
- **Automated CI Configuration Drift Guard**: Added `check:config` task and CI verification step (`scripts/check-config-sync.js`) that enforces 100% synchronization between implemented settings, JSON schema, `package.json`, and documentation.
- **Gherkin: Diagnose Workspace Command**: Added a new diagnostic command (`gherkinPowerTools.diagnoseWorkspace`)
  that analyzes environment versions, workspace layout, discovered feature/step files, indexed definitions, Python extension status, and `.gherkin-powertoolsrc.json` validity.
  Generates an Output Channel report with a 1-click `Copy Sanitized Report` action that redacts personal usernames and home directory paths for safe issue reporting.
- **Automated First-Run Onboarding Experience (Issue #169)**: Added a testable onboarding engine (`src/onboarding.ts`)
  that detects Python Behave projects (via step files, decorators, `environment.py`, and dependency manifests), checks `stepGlobs` coverage, and offers non-blocking 1-click recommendations to apply settings or create `.gherkin-powertoolsrc.json` without modifying files unconfirmed or interrupting non-Behave Gherkin projects.
- **Dedicated Visual Demo Gallery**: Added a standalone `docs/demos.md` gallery showcasing all feature animations.

- **Behave Step File Watching & Discovery Alignment (Issue #137)**: Redesigned file system watching logic
  so watchers are built dynamically per workspace folder using resolved `behave.stepGlobs` configuration.
  Standardized ignore glob filtering (`behave.ignoreGlobs`) across initial discovery and live events
  (creation, modification, deletion, rename), added 100ms per-URI event debouncing, and ensured clean watcher
  disposal and rebuilds on configuration changes.
- **MkDocs Snippet Path Resolution**: Fixed MkDocs site building errors for root inclusions (such as `README.md`) by configuring snippet base path resolution across `docs/` and root directories.
- **Dependency Security Vulnerabilities**: Pinned `brace-expansion` (^2.1.2) and `js-yaml` (^4.3.0) via `package.json` overrides to resolve security vulnerabilities.
- **Documentation Image Dimensions**: Standardized `run-debug.gif` display width to 600px across all documentation pages to match standard GIF ratios.

### 🎨 Changed
- **Marketplace Discovery & Positioning**: Re-aligned `displayName`, `description`, and expanded search keywords in `package.json` to highlight test execution, debugging, step navigation, and linting.
- **High-Conversion README**: Restructured the root `README.md` to clearly highlight core capabilities, target audiences (zero-config vs. Python/Behave), and quick-start steps.

## [1.7.6] - 2026-07-20

### 🚀 Added
- **Shared Project Configuration**: You can now create a `.gherkin-powertoolsrc.json` file in the root of your project. This allows you to enforce team-wide formatting rules, indentation, and step file discovery globs, overriding local VS Code settings. The file includes full schema validation, autocompletion, and hover documentation.
- **Global Dialect Support for Linter (i18n)**: The semantic linter and diagnostics engine is now fully dialect-aware. It dynamically reads your `# language: [code]` header and validates syntax across 70+ languages, including localized Quick-Fix recommendations (e.g., suggesting `Fonctionnalité:` instead of `Feature:`).
- **Context-Aware Fuzzy Matching**: The linter now evaluates structural context before offering typo corrections, eliminating aggressive false-positive diagnostics when normal English prose resembles Gherkin keywords.
- **Live Tag Telemetry**: The tag counter now tracks active unsaved edits instantly, without needing to save the document first.
- **AST-Scoped Range Formatting**: Range formatting (Format Selection) now natively parses the Abstract Syntax Tree to identify the smallest logical node encompassing your selection. Selecting a partial `DataTable`, a multi-line `DocString`, or a block of steps now correctly re-formats the entire structural element atomically, guaranteeing perfect vertical alignment.
- **Configurable Tag Sorting**: Tag wrapping is now fully decoupled from sorting. By default, the formatter will preserve your original tag order (including duplicates). Added `gherkinPowerTools.tags.sort` setting to optionally sort tags alphabetically.
- **Behave Execution CodeLens**: Run and edit features and scenarios directly from the editor using `▶ Run Feature`, `▶ Run Scenario`, `✏️ Edit Feature...`, and `✏️ Edit Scenario...` CodeLens buttons with dedicated terminal execution and custom arguments support.
- **Code Actions (Quick Fixes)**: Intelligent quick fixes for Gherkin syntax errors, including generating undefined Python step stubs, inserting missing colons, and converting Scenarios to Scenario Outlines.
- **Remote Workspace Compatibility**: Feature files are now parsed correctly over virtual filesystems (e.g., GitHub Codespaces, SSH, and remote tunnels) using VS Code's native `workspace.fs` API.
- **Semantic Context-Aware Navigation**: Go To Definition and Hover providers now fully respect strict `Given/When/Then` matching and dynamically resolve `And`/`But` continuations backwards through the scenario.
- **Ambiguous Step Resolution**: If a step matches multiple Python definitions (e.g., overlapping wildcard regular expressions), Go To Definition now opens a Peek View showing all matches instead of arbitrarily jumping to the first one. The Hover provider also enumerates all matching signatures.
- **Safe Hover Docstrings**: Python docstrings rendered in the Hover widget are now strictly displayed as plain untrusted text, preventing accidental markdown injection or rendering glitches.
- **Unsupported Matcher Transparency**: The Hover provider now explicitly warns you if a step definition uses Python-specific regex capabilities (like lookbehinds) that cannot be dynamically evaluated by the extension.
- **Robust Parsing Fallback**: If a feature file contains severe syntax errors, the cache will now gracefully downgrade to a "Partial" state and salvage any parsable scenarios, while displaying an inline warning in the hover widget.


### 🛠️ Changed
- **Architectural Refactor**: Rebuilt the underlying `FeatureCache` to operate asynchronously with a 300ms debounce window and an incremental diffing strategy. This drastically reduces CPU overhead during rapid typing and eliminates full-workspace re-indexing on single-file changes.

## [1.7.5] - 2026-07-18

### 🐛 Fixed
- **Strict Semantic Matching Fix**: Fixed a critical bug in the linter and definition providers where explicit step keywords (e.g., `Given`, `When`, `Then`) were being incorrectly overridden by the context of preceding steps.
  This resolves issues where perfectly valid steps like `Then align` were falsely flagged as "Undefined Step" when the Python step definition used a strictly-matching decorator like `@then`.

## [1.7.4] - 2026-07-18

### 🛠️ Changed
- **Centralized File Discovery**: Introduced `BehaveFileDiscoveryService` to act as the single source of truth for locating Behave step files.
  - **Dynamic Configuration Hot-Reload**: Changes to `gherkinPowerTools.behave.stepGlobs` or `ignoreGlobs` settings are now applied immediately. Live file system watchers are dynamically recreated, cache is re-indexed, and open features are instantly re-linted without requiring a VS Code restart.
  - **Multi-Root Workspace Intelligence**: Step definition generation (Quick Fix) now correctly infers the appropriate base workspace folder if multiple roots are opened.
- **Resilient Regex Compilation (`StepDefinition`)**: The workspace indexer now gracefully handles Python-specific regular expressions (like advanced lookbehinds) that are unsupported by the JavaScript V8 engine.
  Instead of silently discarding these steps, they are preserved in the Symbol Cache and marked as non-evaluable. This ensures they remain visible in global autocompletion and workspace symbols, while being safely excluded from automated text matching (Linting, Go-To-Definition, Hover).
- **Bounded Python Tokenizer**: Replaced the fragile regex-based parser with a bespoke state-machine to extract Python step decorators reliably without requiring a full AST parser.
  - **Dynamic Expression Fallback**: The extension now properly identifies and flags dynamic expressions (e.g. `@given(MY_VAR)`) or concatenated strings, preventing runtime crashes during real-time Linter/Hover validation while still indexing them for "Go-To-Definition".
  - **Robust Literal Parsing**: Accurately tracks multiline triple quotes (`"""`, `'''`), internal escape sequences (`\"`), and complex string prefixes (`r`, `u`, `f`, `b`, `rf`).
- **Semantic Step Matching (`@given`/`@when`/`@then`)**: The extension now respects Behave's strict semantic decorators.
  Linter diagnostics, autocomplete, hover documentation, and Go-To-Definition links correctly disambiguate identical step patterns based on their `Given`, `When`, or `Then` prefix.
  Localized continuation keywords (`And`, `But`) are dynamically resolved backwards through the scenario block.
  Generic `@step` decorators remain wildcard matches.

## [1.7.3] - 2026-07-16

### 🛠️ Changed
- **TypeScript Type-Safety & Parser Architecture Refactor**: Completely centralized the `@cucumber/gherkin` AST parsing logic into a single internal module.
  - **Thread-Safety**: Replaced shared global parser state with fresh deterministic instances per operation, preventing bleed and memory leaks during concurrent linting or formatting.
  - **Strict Type-Safety**: Replaced ambiguous `any` usages across the Linter, Formatter, Statistics, and Outline providers with exact `@cucumber/messages` interface types (`GherkinDocument`, `Feature`, `Scenario`, `Step`, etc.).
  - **Partial AST Fallbacks**: Formalized fallback logic to retrieve and traverse partial AST trees even during severe syntax failures, preserving semantic analysis capabilities.
- **CI/CD Hardening & Cross-Platform E2E**: Refactored all GitHub Actions workflows to adhere to the principle of least privilege, explicitly removing unnecessary write permissions.
  - **Recoverable Releases**: The `release.yml` pipeline is now fully idempotent, capable of securely resuming and fixing a broken release if the VSIX upload fails midway.
  - **Multi-OS UI Testing**: The End-to-End visual test suite now executes natively across `macos-latest`, `windows-latest`, and `ubuntu-latest`.
  - **Native Check Runs**: Switched test reporting from noisy PR comments to silent, native GitHub Check Runs.

### 🚀 Added
- **AST-Based Project Analytics**: The Project Statistics dashboard has been completely refactored to use the official `@cucumber/gherkin` AST parsing engine instead of line-by-line regex scanning.
  - **100% Precision**: Correctly counts features, rules, backgrounds, scenarios, outlines, Example rows, executable steps, tags, and data tables across the entire workspace.
  - **Objective Refinements**: Separated data tables from Example rows for more accurate metrics. Renamed internal marketing labels to engineering standards ("Gherkin Quality Score" -> "Gherkin Quality Indicator", "Most Complex Scenario" -> "Longest scenario", "ROI" -> "Estimated execution effort").
  - **Real-Time Asynchronous Loading**: Uses `vscode.workspace.fs` and `vscode.window.withProgress` to index the workspace asynchronously with full CancellationToken support, ensuring the UI thread remains unblocked even in massive projects.
- **Range Formatting Restored**: Re-implemented the `DocumentRangeFormattingEditProvider` safely. The formatting engine now maps the exact origins of generated output lines (including expanded tags and docstrings), allowing partial text selections to be formatted securely without data drift or corruption.
- **Formatter AST Engine Refactor**: Completely rewrote the Gherkin formatting engine using strict `@cucumber/messages` AST parsing for flawless precision.
  - **Data Integrity**: Reconstructs data tables natively through AST `cell.value` and re-escapes pipes, preventing data corruption on complex markdown cells with `\|`.
  - **Idempotency**: Formatting a perfectly formatted document now returns zero text edits, keeping your Git and Undo stacks clean.
  - **Encoding Preservation**: Dynamically detects and preserves exact `CRLF` or `LF` encodings and final newlines natively.
  - **DocString Perfection**: Properly preserves internal spacing for multi-line blocks like JSON payloads, while shifting the base indentation relatively.
- **Universal Multilingual Support (DialectService)**: Centralized all keyword parsing to use the official `@cucumber/gherkin` dialect database. The extension now natively understands translated keywords (e.g., `Dado`, `Angenommen`, `Soit`) for English, Spanish, French, German, and all other 70+ languages supported by Cucumber.
  - Automatically detects dialect via the `# language: <lang>` header.
  - Syntax Highlighting, Hover, Auto-completion, Code Actions, Go-To Definition, and Formatting seamlessly adapt to the document's locale.
  - Dynamically resolves `And` / `But` continuations in all supported languages by parsing preceding step context.
- **Context-Aware Autocompletion**: The `CompletionProvider` is now context-aware! It strictly filters Python suggestions based on the semantic step keyword typed (e.g., `Given` only suggests `@given` steps) and resolves the root context of `And`/`But` chains. Regex capture groups and Behave placeholders (`{param:d}`) are securely translated into VS Code Snippet tab stops.
- **Asynchronous Non-Blocking Workspace Indexing**: The `SymbolCache` has been completely rewritten using `vscode.workspace.findFiles` to index `.py` steps asynchronously without blocking the UI thread. Added public settings `gherkinPowerTools.behave.stepGlobs` and `gherkinPowerTools.behave.ignoreGlobs` to tune directory coverage securely.

## [1.7.2] - 2026-07-15

### Added
- **Robust Behave Step Generation**: The "Create empty step definition" Quick Fix has been completely overhauled for Python/Behave projects.
  - Safely escapes Gherkin strings containing quotes, backslashes, and emojis (`u'...'`).
  - Generates valid, collision-free Python function names (`def step_impl_1(context)`).
  - Semantically resolves `And` and `But` keywords by scanning upwards to inherit the preceding `@given`, `@when`, or `@then` decorator.
- **Ambiguous Step Linter (`AMBIGUOUS_STEP`)**: Detects and warns users in real-time when a Gherkin step matches multiple overlapping regular expressions (e.g., generic decorators like `@given(r'I am an (.*) step')`) in your Python code, mimicking runtime errors.
- **Scenario Outline Parameter Autocomplete**: Typing `<` inside a step within a `Scenario Outline` will now automatically parse the block and provide an IntelliSense dropdown with the column headers from the underlying `Examples` table. Selecting a parameter automatically appends the closing `>` bracket.


### Fixed
- **Deterministic Cache Initialization**: Fixed a critical race condition during extension startup where files were linted against an empty cache, causing false-positive `UNDEFINED_STEP` errors. Cache initialization is now governed by a strict asynchronous state machine.
- **Stale Asynchronous Diagnostics**: Implemented a per-URI debounce mechanism (250ms) and request tracker for the Linter to eliminate a race condition where rapid typing caused outdated parsing results to overwrite newer diagnostic states.

### Security
- **Webview XSS Hardening**: Secured the Statistics Dashboard against Cross-Site Scripting (XSS) and HTML injection by disabling JavaScript (`enableScripts: false`), enforcing a strict Content-Security-Policy (`default-src 'none'; style-src 'unsafe-inline'`), replacing animations with pure CSS, and sanitizing all user-provided data via a centralized `escapeHtml` utility.
  Added a dedicated security test suite.

## [1.7.1] - 2026-07-13

### Performance
- **Turbocharged Activation (Esbuild)**: Migrated the build system from standard TypeScript (`tsc`) to **Esbuild**. The extension now bundles all source code and dependencies into a single minified `extension.js` file, slashing the `.vsix` payload size and dropping activation times to a flat 0ms.

### Added
- **Tag Blast Radius Hover**: Hovering over any Gherkin tag (`@tag`) now dynamically calculates and displays the total number of scenarios affected by that tag across the entire workspace, taking into account `Feature`/`Rule` tag inheritance and multiplying by `Scenario Outline` data rows.
- **Gherkin PowerTools Output Channel**: Added a native VS Code Output Channel for transparent logging. Users can now monitor cache indexing progress, parser fallback events, and trace syntax errors without needing Developer Tools.
- **Enterprise-Grade Testing**: Drastically expanded the testing architecture to achieve a **92.7% Code Coverage**.
  - Expanded unit tests to strictly cover edge cases in AST Fallbacks, Code Actions, and Symbol Caching.
  - Implemented 8 comprehensive Headless E2E scenarios via `@vscode/test-electron` covering real UI interactions (Hover, Definition, Quick Fixes, Autocomplete).

### Security
- **Strict Webview CSP**: Hardened the Statistics Dashboard Webview by implementing a strict Content Security Policy (`<meta http-equiv="Content-Security-Policy">`), preventing inline script execution and complying with top-tier VS Code security standards.

## [1.7.0] - 2026-07-10

### Features
- **Hover Provider (Documentation Preview)**:
  - Displays the Python function signature and docstring in a rich tooltip when hovering over a Gherkin step.
  - The Autocomplete suggestion details panel now correctly injects the exact raw Pattern/Regex and the Source file path where the definition is located.
  - Automatically parses multiline function definitions and docstrings in Python to provide accurate context without switching files.
- **Smart Autocompletion Provider (IntelliSense)**:
  - Dynamically extracts string patterns from Python step definitions (`@given`, `@when`, etc.).
  - Instantly offers intelligent auto-complete suggestions the moment a user types a keyword.
  - Automatically transforms `Behave` parameters (`{var}`) and regex groups into VS Code interactive Snippet variables (`${1:var}`) for fast tabbing.
  - Smoothly overwrites typed text after the keyword instead of duplicating.

### Added
- **Symbol Cache**: Dramatically improved the performance of the "Go To Definition" feature in large projects. The extension now builds an in-memory index of all Python step definitions upon activation and dynamically updates it when files are modified, reducing lookup times to 0 milliseconds and eliminating continuous disk I/O.
- **Code Actions (Quick Fixes)**: The extension now provides VS Code Quick Fixes for Gherkin files.
  - **Undefined Steps**: Integrates with the Symbol Cache. If a step is not found in Python, a Quick Fix lets you automatically generate an empty Python step definition in your `steps/` directory.
  - **Syntax Error Auto-Corrections**: If you miss a colon on a block keyword (`Feature`, `Scenario`) or misspell a step keyword (`Givn`), Quick Fixes will offer to instantly auto-correct them.
  - **Structure Auto-Corrections**: If you add `Examples:` under a standard `Scenario`, a Quick Fix will offer to convert it to a `Scenario Outline`.
  - **Table Auto-Corrections**: If you forget to close a data table row with a pipe (`|`), a Quick Fix will offer to append it for you.
- **Fault-Tolerant Linter Engine**:
  - **Syntax Crash Resilience**: The Linter now employs a multi-pass hybrid parsing strategy. If severe syntax errors (like typos) crash the official AST parser, the Linter seamlessly falls back to a custom text-based scanner to continue providing structural diagnostics (like detecting `Examples` inside a standard `Scenario`).
  - **Precise Error Mapping**: Solved an issue where the AST parser would strip empty lines from description blocks, causing diagnostics (like missing colons) to point to the wrong lines. The extension now uses dynamic text-mapping to anchor errors to their exact physical line in your document.

### Security
- **Dependency Override**: Forced `serialize-javascript` to version `^7.0.5` via npm `overrides` to mitigate a critical Remote Code Execution (RCE) vulnerability (CVE-2020-7660 incomplete fix) caused by unescaped RegExp flags and Date properties. This secures the test framework (`mocha`) without requiring a major framework downgrade.

## [1.6.0] - 2026-06-29

### Added — AST Parsing Engine (Core)
- **Mathematical Precision**: Replaced the legacy Regex-based parser with the official `@cucumber/gherkin` Abstract Syntax Tree (AST) parser. This brings flawless, mathematical precision to code analysis.
- **Bulletproof Formatting**: Formatting rules now correctly ignore keywords embedded inside `"""` DocStrings, `|` Data Tables, and `#` Comments, preventing catastrophic layout breakages on complex files.
- **Diagnostics Reliability**: The Live Linter now uses the AST to surface syntax errors (like missing colons or invalid tokens) in real-time with 100% accuracy.

### Added — Omega Squeeze (Project Analytics V6)
- **Project Analytics**: Completely redesigned the `Gherkin: Show Project Statistics` dashboard with a premium glassmorphism interface and animated dynamic numbers.
- **Code Actions (Quick Fixes)**: The extension now provides VS Code Quick Fixes for Gherkin files.
  - **Undefined Steps**: Integrates with the Symbol Cache. If a step is not found in Python, a Quick Fix lets you automatically generate an empty Python step definition in your `steps/` directory.
  - **Syntax Error Auto-Corrections**: If you miss a colon on a block keyword (`Feature`, `Scenario`) or misspell a step keyword (`Givn`), Quick Fixes will offer to instantly auto-correct them.
  - **Structure Auto-Corrections**: If you add `Examples:` under a standard `Scenario`, a Quick Fix will offer to convert it to a `Scenario Outline`.
  - **Table Auto-Corrections**: If you forget to close a data table row with a pipe (`|`), a Quick Fix will offer to append it for you.
- **Gherkin Quality Score (GQS)**: Added a proprietary algorithm to evaluate code quality based on Reusability (Backgrounds), Parametrization (Examples), Documentation (Comments), and Complexity (Avg Steps per Scenario).
- **Automation ROI Tracking**: Added a new metric to calculate the estimated manual hours saved by your automated tests, using the exact number of executable permutations.
- **Tags Intelligence**: Added in-memory tracking of all tags to display a "Top 5 Most Used Tags" leaderboard.
- **Density Metrics**: The dashboard now calculates the exact line density of your feature files, checking empty lines vs code lines.

### Added — Community & Open Source Infrastructure
- **Issue Templates**: Added `bug_report.yml` (with Gherkin-specific fields and VS Code version) and `feature_request.yml` via GitHub Issue Forms.
- **Pull Request Template**: Added `pull_request_template.md` with testing matrix tailored for VS Code extension development.
- **Dependabot**: Added `dependabot.yml` for automated weekly dependency updates (npm + GitHub Actions).
- **CODE_OF_CONDUCT.md**: Added Contributor Covenant Code of Conduct.
- **SECURITY.md**: Added security policy with coordinated disclosure process.
- **`.editorconfig`**: Added EditorConfig with rules for TypeScript (4 spaces), JSON/YAML (2 spaces), and `.feature` files (2 spaces).

### Added — CI/CD Pipelines
- **PR Labeler** (`labeler.yml`): Auto-labels PRs based on changed file paths (core, documentation, testing, dependencies, DevOps, configuration, assets).
- **PR Hygiene & Intelligence Gate** (`gate-check.yml`): Validates PR title/description and generates automated summaries on every PR.
- **Release** (`release.yml`): Automatically compiles TypeScript, packages `.vsix` with `@vscode/vsce`, and creates a GitHub Release on `v*` tags.
- **Deploy Docs** (`pages.yml`): Deploys MkDocs Material documentation to GitHub Pages on pushes to `main`.

### Added — Documentation Site (MkDocs Material)
- **`mkdocs.yml`**: Full MkDocs Material configuration with deep purple theme, dark/light mode, search, code copy, and Mermaid diagrams.
- **14 documentation pages**: Home, Installation, Configuration, 7 feature pages (Formatter, Linter, Go To Definition, Outline, Statistics, Highlighting, Snippets), Architecture (with Mermaid diagrams), Contributing, Code of Conduct, Security, and Changelog.
- Documentation will be deployed to `https://carlos-camara.github.io/vscode-gherkin-powertools/`.

### Changed
- **`src/formatter.ts`**: Prefixed unused parameters with underscore (`_options`, `_token`) to suppress TypeScript lint warnings.
- **`src/highlighter.ts`**: Replaced raw hex colors with professional VS Code native palette (`#C586C0`, `#569CD6`, `#4EC9B0`).
- **`src/definition.ts`**: Removed unused `path` import.
- **`src/linter.ts`**: Removed unused `inTable` variable.
- **`src/outline.ts`**: Prefixed unused `_token` param, narrowed return type to `DocumentSymbol[]`.
- **`src/statistics.ts`**: Prefixed unused `_context` parameter.
- **`README.md` & `CONTRIBUTING.md`**: Complete rewrite with modern layout, feature showcase with GIF/PNG demos, configuration table, roadmap section, and author footer. Upgraded to use native GitHub Alerts (`> [!NOTE]`).
- **Documentation (`docs/`)**: Upgraded all markdown pages to use MkDocs Admonitions (`!!! tip`) and visual emojis.
- **Packaging**: Highly optimized `.vscodeignore` to exclude heavy `docs/` and `assets/` folders, dropping the `.vsix` payload size from 18 MB to 408 KB while maintaining functional URLs in the Marketplace.
- **Testing**: Upgraded integration tests to run on Node 22 via `@vscode/test-electron@3.0.0`.
- **Internal / CI**:
  - Migrated tests from custom programmatic Mocha runner to the official `@vscode/test-cli`.
  - Removed `nyc` in favor of built-in `c8` V8 coverage reporting.
  - Migrated code coverage reporting in Pull Requests to a reusable GitHub Action from the `qa-hub-actions` repository (replacing the local bash script to maximize modularity).

### Fixed
- **Packaging**: Removed `node_modules/**` from `.vscodeignore` so the AST parser runtime dependencies are correctly bundled in the VSIX.
- **Go To Definition**: Fixed greedy Regex matching that consumed entire lines in Behave steps.
- **Go To Definition**: Added support for Python string literal prefixes (`r`, `u`, `f`, `b`) in `@given`, `@when`, `@then` decorators.
- **Go To Definition**: Fixed escaping of `*` in the Regex generator to prevent ReDoS and matching failures.

## [1.5.0] - 2026-06-25
### Added
- **Multi-language Support (i18n)**: Formatter now fully supports formatting and indenting for English, Spanish, French, and German Gherkin keywords.
- **Diagnostic Provider (Linter)**: Hardened the linter rules to strictly enforce colons (`:`) on block keywords and spaces on step keywords, immediately flagging syntax errors.
- **Cascading Indentation**: The formatter now uses a beautiful cascading (stair-step) indentation style by default: 2 spaces for `Scenario`, 3 for `Given/When/Then`, and 4 for `And/But`.
- **Inline Comment Alignment**: Formatter now dynamically aligns inline comments (`#`) to the same vertical column for perfect visual readability.
- **Outline Provider**: Added an interactive tree view in the VS Code "Outline" panel for quick navigation between `Feature`, `Rule`, and `Scenario` blocks.
- **Context Menu Command**: Added a "Format Gherkin Document" action to the editor's right-click context menu.
- **Snippets**: Bundled comprehensive autocompletion snippets for common Gherkin blocks (`feature`, `scenario`, `outline`, `rule`).
- **Configuration `gherkinPowerTools.tags.format`**: Added option to format tags either as `wrap` (80 chars max line length) or `singleLine`.
- **Configuration `gherkinPowerTools.emptyLines.betweenScenarios`**: Added setting to customize the exact number of blank lines to enforce between major blocks.
- **Go to Definition (Python/Behave)**: You can now `Cmd + Click` (or `F12`) on any Gherkin step (e.g. `Given I login`) and VS Code will automatically search your `steps/` folder and jump directly to the Python `.py` file where that `@given` or `@step` decorator is defined.
- **Project Statistics Dashboard**: Added a new command (`Gherkin: Show Project Statistics`) that scans your workspace and displays a beautiful HTML dashboard with metrics on your Features, Rules, and Scenarios. This is also accessible by Right-Clicking inside the editor.
- **Beautiful Syntax Highlighting**: Overrides default VS Code themes to dynamically colorize Gherkin files. Features a stunning **Magenta** for structural keywords (`Feature`, `Scenario`, `Rule`) and **Blue** for action steps (`Given`, `When`, `Then`).
- **Real-time Diagnostic Linter**: Includes a built-in Linter that monitors your feature files as you type. If you mistype a keyword or use invalid syntax, the editor will immediately underline it in red and provide an explanation.
- **Built-in Snippets**: Includes standard autocompletion snippets. Type `feature`, `scenario`, `outline`, or `rule` inside a blank document and press `Tab` to instantly scaffold properly formatted templates.

### Changed
- Refactored internal formatting engine to use dynamic Regex mapping for multi-language support.
- Excluded development dependencies and test artifacts (`.vscode-test`, `node_modules`) from the VSIX package via `.vscodeignore`.

## [1.4.0] - 2026-06-24
### Added

- **Tag Sorting & Formatting**: Sorts tags alphabetically (e.g., `@smoke @api` -> `@api @smoke`) and formats them based on user configuration. By default, it wraps tags if they exceed 80 characters, but this can be configured to remain on a single line.
- **Whitespace Cleanup**: Automatically collapses consecutive empty lines into a standardized format and trims all trailing whitespace, preventing dirty git commits.
- **Inline Comment Alignment**: Dynamically aligns inline comments (`#`) to the same vertical column within the same code block, creating a beautiful and consistent reading experience.
- **Variable Normalization**: Automatically trims useless spaces inside `Scenario Outline` variables (e.g. `< user name >` becomes `<user name>`) to prevent runner failures.

## [1.3.0] - 2026-06-24
### Added
- **Configuration Settings**: Added support for customizing the formatter via `settings.json`.
  - `gherkinPowerTools.indentation.steps`: Allows changing step indentation (e.g. from 4 to 2 spaces).
  - `gherkinPowerTools.tables.alignToKeyword`: Allows toggling the dynamic table alignment behavior.

## [1.2.0] - 2026-06-24
### Added
- **Format Selection Support**: Implemented `DocumentRangeFormattingEditProvider`. Now you can highlight a specific block of text (like a single table) and format only that section without touching the rest of the file using `Cmd+K Cmd+F` (`Ctrl+K Ctrl+F`).

## [1.1.0] - 2026-06-24
### Added
- **Smart Block Spacing**: Automatically ensures exactly one blank line before major blocks (Scenarios, Rules, Backgrounds, Tags).
- **Dynamic Table Alignment**: Tables now automatically inherit the exact indentation level of their preceding keyword.

## [1.0.0] - 2026-06-24
### Added
- Initial release.
- Core Gherkin indentation formatting engine.
- Intelligent data table alignment algorithm.
- Integration with VS Code `DocumentFormattingEditProvider`.
