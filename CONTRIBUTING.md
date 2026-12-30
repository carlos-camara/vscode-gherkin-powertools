# Contributing to Gherkin PowerTools

Contributions to **Gherkin PowerTools** are welcome. This document explains the architecture, local project setup, and submission process.

---

## 🏗️ Architecture Overview

The extension is written in **TypeScript** and uses the native **VS Code Extension API**. It is built with performance and maintainability in mind.

Here is a breakdown of the core modules located in the `src/` directory:

- **`extension.ts`**: The entry point and minimal composition root. Bundled via Esbuild for fast activation. Delegates capability registration to specialized submodules in `src/activation/`.
- **`src/activation/`**: Contains modular activation logic for `lifecycle.ts` (`ExtensionLifecycle`), `commands.ts`, `migration.ts`, `contextService.ts`, and `walkthrough.ts`.
- **`eventBus.ts`**: The centralized publish/subscribe Workspace Event Bus. It handles file watchers and decouples feature modules from VS Code workspace events.
- **`formatter.ts`**: The core AST-based formatter. It handles indentation, table alignment, auto-casing, and tag wrapping based on `@cucumber/gherkin` parses.
- **`highlighter.ts`**: Implements custom semantic syntax highlighting via VS Code's `createTextEditorDecorationType` API.
- **`linter.ts`**: Uses the official `@cucumber/gherkin` AST parser to perform real-time syntax checking. Generates `vscode.Diagnostic` warnings to underline mistakes in the editor.
- **`definition.ts`**: The Go-To-Definition provider. Accesses `cache.ts` for instant lookups.
- **`outline.ts`**: Constructs the hierarchical tree of `Feature > Rule > Scenario` for the VS Code Outline panel.
- **`folding.ts`**: AST-backed `GherkinFoldingRangeProvider` for folding Features, Rules, Backgrounds, Scenarios, Examples, Data Tables, DocStrings, and comment blocks.
- **`inlayHints.ts`**: Displays inline Python parameter name hints next to matched step arguments.
- **`renameProvider.ts`** & **`references.ts`**: Workspace-wide step rename (`F2`) with Refactor Preview and bidirectional Find All References (`Shift+F12`).
- **`impactCodeLens.ts`** & **`antiPatternEngine.ts`**: Real-time Blast Radius CodeLenses on Python step definitions and heuristic BDD anti-pattern analysis.
- **`environmentIndex.ts`** & **`behaveConfig.ts`**: Indexes Behave `environment.py` hooks/fixtures and auto-discovers `behave.ini` / `pyproject.toml` step paths.
- **`testController.ts`**, **`execution.ts`**, **`pythonRuntime.ts`**, **`projectConfigResolution.ts`**: Native VS Code Test Explorer controller, shared 4-tier Python runtime resolution and managed `shell: false` process orchestration, live step tracking (Run & Debug), duration badges, and unified project config resolution.
- **`src/frameworks/`**: Multi-framework contracts, registry, per-project ownership, normalized identities (`contracts.ts`, `registry.ts`, `ownership.ts`, `identities.ts`), zero-execution `pytest-bdd` detection/discovery/bindings/extractors/matchers/visibility/fixtures/editor/refactoring/analytics (`pytestBdd*.ts`), trusted collection (`pytestBddCollection.ts`), exact selection (`pytestBddSelection.ts`), serial-mode guard (`pytestExecutionModeGuard.ts`), and Test Explorer metadata (`testExplorerMetadata.ts`).
- **`statistics.ts`**: Generates the interactive HTML Webview dashboard by parsing workspace files to count BDD metrics.
- **`codeAction.ts`**: Generates quick fixes (💡) for undefined steps or syntax typos.
- **`completion.ts`**: Smart IntelliSense autocompletion parsing regex into Snippets.
- **`cache.ts`**: Asynchronous caching engine that non-blockingly indexes the workspace via `vscode.workspace.findFiles`.
- **`logger.ts`**: Native VS Code Output Channel for tracing.
- **`hover.ts`**: Provides hover information such as function signatures, docstrings, and tag blast radius.
- **`parser.ts`**: Handles AST parsing and caching of Gherkin documents.
- **`dialect.ts`**: Provides i18n support by matching localized Gherkin keywords.
- **`discovery.ts`**: Centralized service for Behave step-file discovery, configuration normalization, and reactive file watchers.
- **`diagnostics.ts`**: Diagnostic engine (`Gherkin PowerTools: Diagnose Workspace`) collecting system metrics, discovery stats, and redacting paths for safe troubleshooting.
- **`ast.ts`**, **`graph.ts`**, **`bootstrap.ts`**: Centralized memoized AST repository, transactional `WorkspaceGraph`, and cancellable `DeferredBootstrap` lifecycle.
- **`configuration.ts`**, **`defaults.ts`**, **`rules.ts`**, **`suppressions.ts`**: Unified configuration resolution, rule metadata registry, and `.gherkin-pt-suppressions.json` ledger.
- **`refactoring.ts`**, **`impactAnalysis.ts`**, **`commandCenter.ts`**, **`onboarding.ts`**, **`contextualDiscovery.ts`**, **`history.ts`**, **`fileLifecycle.ts`**, **`indexingFeedback.ts`**: Refactoring, impact analysis, Command Center, deferred onboarding, contextual discovery, branch-isolated history, root-removal cleanup, and startup indexing feedback.
- **`src/executionInspector/`**: Framework-independent `ExecutionAdapter` and `ExecutionAdapterRegistry` (`adapter.ts`, `defaultAdapters.ts`, `behaveAdapter.ts`, `pytestBddAdapter.ts`, `pytestBddReporter.ts`, `pytestOutcomes.ts`), normalized models and pure zero-`vscode` analytics/exporters (`core.ts`, `vocabulary.ts`, `fingerprint.ts`, `analytics/`), bounded `ExecutionResultStore` (`store.ts`), sidebar (`sidebarProvider.ts`), and webview (`webview/`).
- **`src/webview/`**, **`src/utils/`**, **`src/cli/`**: Shared webview CSP/XSS/theme/a11y/messaging/state-persistence primitives (`src/webview/`), cross-platform URI canonicalization, ReDoS-safe regexes, pinned Python BDD toolchain matrix (`toolchainMatrix.ts`), non-blocking fs probes, and Workspace Trust guards (`src/utils/`), and the standalone CLI + SARIF 2.1.0 reporter (`src/cli/`).

### Architecture Rules

To maintain compatibility and prevent side effects in users' workspaces, developers must adhere to the following strict boundaries:
- **No Global Configuration Overrides**: The extension must *never* specify global (unscoped) overrides for native VS Code settings (e.g., `testing.*` or global `editor.*`) in `package.json`.
  `contributes.configurationDefaults` is strictly restricted to language-scoped `"[feature]"` entries (such as `"[feature]": { "editor.formatOnType": true }`), enforced by `src/test/suite/architecture.test.ts`. Global overrides silently break other extensions installed by the user.
- **Test Controller Coexistence**: The extension must safely coexist with other extensions that provide their own Test Controllers and Profiles (like Python `pytest` or `Coverage`). Our Test Controller should not assume it is the only one in the workspace. Any E2E UI test must instantiate Mock controllers with unique IDs to avoid ID collisions with the real extension background processes.
- **Transactional Graph State**: The `WorkspaceGraph` coordinates the semantic index. Any mutation of the graph state *must* occur inside the `graph.executeTransaction()` wrapper to guarantee atomic commits and failure isolation.
  Services requiring graph reads must query the immutable `graph.currentGeneration` object. Tests needing to inject state outside of the transaction queue should exclusively use the test-only helper `graph.setNodeForTest()`.
- **Lifecycle and Disposal Rules**: When implementing global singletons or event-driven services (e.g., `MetricsLogger`), event listeners (such as `onDidChangeConfiguration`) must not be hidden inside class constructors. Instead, they must be explicitly bound and tracked via the `ExtensionContext.subscriptions` in the activation phase to prevent memory leaks.
- **Testing Requirements**: Any global state used by singletons must be explicitly cleared using dedicated `reset()` methods during the test `teardown()` phase to prevent cross-test pollution and state leaking.

### Contributors Deep-Dive: Implementing a new Anti-Pattern Rule

When contributing a new rule to the `AntiPatternEngine`, you must implement the `AntiPatternRule<T>` interface located in `src/antiPatternEngine.ts`.
1. **Rule Classification**: You must categorize your rule appropriately (Correctness, Reliability, Maintainability, Style) via `RuleMetadata`. Do not treat subjective heuristics (Maintainability) as objective Correctness errors.
2. **Object Configuration**: If your rule relies on numeric thresholds (e.g., maximum steps), you must declare a generic configuration interface `<T>` (e.g., `OversizedScenarioParams`) and provide sensible defaults in `defaultParams`. The engine will automatically pass the resolved configuration object to your `analyze()` method.
3. **Immutability**: Analyze the `WorkspaceGraph` strictly in a read-only manner. Do not mutate nodes during analysis.

### Contributors Deep-Dive: Implementing a new LanguageService Provider

When adding a new Language Service provider (e.g. `HoverProvider`, `CodeLensProvider`, or `CompletionItemProvider`), you must adhere to the following strict architectural constraints to ensure it performs efficiently and without cross-platform bugs:

1. **Never perform synchronous disk I/O**: Language providers are called hundreds of times per second. Query the `WorkspaceGraph` or `SymbolCache` synchronously, as they represent the in-memory state.
2. **Always route through `ResourceIdentity.getCanonicalUriString()`**: VS Code URI representations vary by platform (`file:///Users/C...` vs `file:///users/C...`). When you extract a URI from a `vscode.TextDocument` or `vscode.Uri` provided by the extension host to look up a node in the graph,
   you **MUST** convert it using the `ResourceIdentity` canonifier before executing `.get(...)` or `.has(...)` on internal Maps. Failing to do so will result in providers breaking silently on macOS and Windows (case-insensitive filesystems).

### Contributors Deep-Dive: Implementing a Custom `ExecutionAdapter`

To integrate another Gherkin test runner without introducing a second VS Code `TestController` or leaking framework assumptions into the Execution Inspector, implement `ExecutionAdapter` (`src/executionInspector/adapter.ts`):

1. **Declare Truthful `ExecutionCapabilities`**: Set each flag (`scenarioStatus`, `stepStatus`, `stepDurations`, `stepTimestamps`, `hookDurations`, `structuredAssertionDiff`, `executionLogs`, `stepOutput`, `sourceNavigation`, `debugging`, `outlineExampleGranularity`) to match what your runner actually emits. Never fabricate timings or unsupported actions.
2. **Emit `NormalizedExecutionEvent`s via `runTarget(context)`**: Use `context.resolveScenario(line, name)` to map runner reports back to executable leaf descriptors, call `context.onEvent(...)` with normalized events, forward terminal output to `context.onOutput(...)`, honor `context.token` cancellation, and return an `ExecutionTargetResult` (`exitCode`, `executionEventsEmitted`).
3. **Omit `debugTarget` When Unsupported**: Only implement `debugTarget(context)` when `capabilities.debugging === true`. `GherkinTestController` and the webview boundary automatically block debug actions when `debugging` is `false`.
4. **Register via `ExecutionAdapterRegistry` with Disposal**: Register your adapter with `registry.register(adapter)` (implementing `supportsWorkspace?(uri, folder)` for mixed multi-root workspaces) and push the returned idempotent `vscode.Disposable` onto `ExtensionLifecycle` / `context.subscriptions`.
5. **Verify Contract Compliance**: Add or extend contract tests in `src/test/suite/frameworkIndependentExecutionContracts.test.ts` and `src/test/suite/architectureContributorDocsValidation.test.ts`, and verify zero `vscode` imports in pure analytics via `npm run test:analytics`.

---

## 🛠️ Local Setup

1. **Prerequisites**: Ensure you have [Node.js](https://nodejs.org/) (v22+) and [npm](https://www.npmjs.com/) installed.
2. **Clone the repository**:
   ```bash
   git clone https://github.com/carlos-camara/vscode-gherkin-powertools.git
   cd vscode-gherkin-powertools
   ```
3. **Install dependencies**:
   ```bash
   npm ci
   ```
4. **Compile the TypeScript code**:
   ```bash
   npm run compile
   ```
5. **Build the CLI executable**:
   ```bash
   npm run esbuild
   ```
6. **Run the Extension**:
   - Press `F5` in VS Code to open a new "Extension Development Host" window.
   - Any changes you make to the code can be tested by reloading the Development Host (`Cmd + R` / `Ctrl + R`).

To test the CLI locally after building:
```bash
node dist/cli.js --help
```

---

## 🧪 Testing

The official `@vscode/test-electron` framework coupled with Mocha is used to run tests. Tests are split into two categories to maximize efficiency and reliability:

### Type Checking, Static Lint & Configuration Drift Check
To verify strict TypeScript types, static security/quality rules, and 100% synchronization across `package.json`, `gherkin-powertools.schema.json`, and `docs/configuration.md`:
```bash
npm run typecheck
npm run lint
npm run check:config
npm run check:security
npm run check:deps
npm run check:workflows
npm run check:test-quality
npm run check:release-gate
npm run check:reproducible-build
npm run check:ci-reliability
npm run check:release-notes
npm run check:recovery
npm run check:media
npm run check:marketplace
```

*(For offline environments, run `npm run check:deps:offline` instead of `npm run check:deps`.)*

### Coverage & Test Quality Matrix

CI runs `npm run coverage` on Linux (`c8` filtered to production `src/**/*.ts` via `scripts/filter-lcov.js`) and enforces both line coverage (`MIN_COVERAGE`, default `70%`) and branch coverage (`MIN_BRANCH_COVERAGE`, default `75%`) in `.github/scripts/report-coverage.sh`.
Baseline `v1.9.0` coverage exceeds `85%` lines and `75%` branches across `1,550+` Extension Host tests plus pure Node analytics (`npm run test:analytics`), current-stable VS Code (`npm run test:stable`), pinned Python BDD matrix (`npm run test:python-matrix`), mixed-workspace benchmarks (`npm run bench:mixed`), and cross-OS E2E suites.

| Critical Behavior Area | Primary Test Suites | Audited Gap Status |
| --- | --- | --- |
| **Activation, Commands & Context Keys** | `architecture.test.ts`, `activationPerformance.test.ts`, `commands.test.ts`, `extension.test.ts`, `testCoverageQualityAudit.test.ts` | Closed: replaced vacuous `try/catch` + `assert.ok(true)` in `commands.test.ts`, added untrusted guard test, and added full branch coverage for `src/activation/contextService.ts`. |
| **Formatter, Linter & Quick Fixes** | `formatterIdempotence.test.ts`, `formatterSemanticPreservation.test.ts`, `lintRulesAudit.test.ts`, `staleLintDiagnostics.test.ts`, `quickFixAndFixAllValidation.test.ts`, `linter.test.ts` | Closed: replaced discarded-diagnostic `assert.ok(true)` in `linter.test.ts` with explicit diagnostic checks. |
| **Navigation, Hover, Completion & Refactoring** | `navigationProvidersValidation.test.ts`, `intellisenseRankingAccuracy.test.ts`, `multilingualStepRename.test.ts`, `pythonStepRenameRangePrecision.test.ts`, `integrationHover.test.ts` | Closed: replaced 0-assertion, 4s sleep in `integrationHover.test.ts` with polling, `try/finally` cleanup, and real assertions. |
| **Workspace Graph, Config & Anti-Patterns** | `graph.test.ts`, `configSync.test.ts`, `configValidationMessages.test.ts`, `multiRootWorkspaceIsolation.test.ts`, `antiPatternDiagnostics.test.ts` | Closed: replaced vacuous assertions in `graph.test.ts` and `antiPatternDiagnostics.test.ts` and removed 2s blind sleep in `configSync.test.ts`. |
| **Native Testing & Execution Inspector** | `testController.test.ts`, `executionContracts.test.ts`, `executionAnalyticsPure.test.ts`, `executionEmptyErrorStates.test.ts`, `outlineParameterInsights.test.ts`, `terminologyIconsAudit.test.ts` | Verified: pure zero-`vscode` analytics suites plus full Extension Host and webview integration checks. |
| **Multi-Framework (`pytest-bdd`) & Mixed Workspaces** | `frameworkOwnership.test.ts`, `pytestBddCollection.test.ts`, `pytestBddExecutionAdapter.test.ts`, `pytestBddDebugging.test.ts`, `pytestWorkspaceAnalytics.test.ts`, `mixedWorkspacePlatformMatrix.test.ts`, `behaveSharedRegressionGuard.test.ts` | Verified: live pinned Behave + `pytest-bdd` minimum (`3.10`) and current (`3.13`) matrix pairs, mixed multi-root isolation, and Behave regression guards. |
| **Security, Trust, CSP, CLI & Packaging** | `workspaceTrustEnforcement.test.ts`, `webviewCspAudit.test.ts`, `unsafeHtmlRenderingPrevention.test.ts`, `processExecutionSecurity.test.ts`, `cliSecurityValidation.test.ts`, `vsixPackageAudit.test.ts` | Verified: negative paths, boundary validation, and supply-chain gates covered across unit and subprocess tests. |

Run `npm run check:test-quality` (`node scripts/audit-test-quality.js`) to detect unallowlisted skipped tests (`benchmark.perf.test.ts` is the sole allowlisted opt-in `RUN_BENCHMARKS=true` suite), vacuous `assert.ok(true)` assertions, zero-assertion suites, mock-only swallowed failures, and flaky multi-second sleeps.

### CLI Build & Conformance Tests
To bundle the self-contained, zero-runtime-dependency standalone CLI package (`dist-cli/`, verified to require only Node.js built-in modules) and check CLI conformance against the extension engine (CLI tests run as part of the unit test suite):
```bash
npm run build:cli
node dist-cli/cli.js --version
```

### Unit and Architecture Tests
To run ultra-fast unit tests that validate the AST processor and algorithms, as well as the **Architecture Validation Test Suite** (which ensures all commands are registered, watchers are disposed, and bootstrap completes successfully):
```bash
npm run test
```

To run the unit and architecture tests and generate an LCOV coverage report:
```bash
npm run coverage
```

### End-to-End (E2E) UI Tests
To run native UI integration tests that launch a real VS Code instance and test features like formatting, outline generation, and linting directly via the VS Code Extension APIs:
```bash
npm run test:e2e
```

> [!IMPORTANT]
> Always ensure that all tests pass before submitting a Pull Request. If you are adding a new feature, please add a corresponding test case in the `src/test/` directory.

---

## 🤖 CI/CD Pipeline

The CI/CD pipeline ensures that all code meets our quality and security standards.

### Supply-Chain Immutability

To prevent supply-chain attacks, **all third-party GitHub Actions must be pinned to a full 40-character commit SHA**, not a mutable tag or branch (e.g., `@v2` or `@main`).
This guarantees that the exact execution logic cannot be silently altered by an upstream provider.
- You must leave a readable comment next to the SHA indicating the intended version/tag (e.g., `# v2.1.0`).
- `.github/actions/setup-build/action.yml` pins `actions/setup-node` to `v7.2.0` (`node24` runtime) and sets `package-manager-cache: false` on its clean release step (`inputs.use-cache != 'true'`) so automatic caching cannot re-enable during release builds.
- If you add or modify a GitHub workflow, run `npm run check:workflows` (`node scripts/test-workflow-policy.js`) locally (the same check is also enforced automatically in CI via `.github/workflows/lint.yml`) to verify that all third-party action references are pinned to immutable 40-character commit SHAs.

Coverage reporting and other QA gates are handled by these rigorously pinned actions.

### CI Reliability Guarantees

Run `npm run check:ci-reliability` (`node scripts/audit-ci-reliability.js`, enforced automatically in `lint.yml` and `release.yml`) whenever editing `.github/workflows/*.yml`.
All workflows enforce:
- **Isolated PR Concurrency & Safe Deployments**: PR workflows scope concurrency by `${{ github.event.pull_request.number || github.ref }}` so concurrent PRs never cancel each other, multi-trigger workflows cancel only stale PR runs (`github.event_name == 'pull_request'`) while preserving `main` push runs, and deployment workflows (`release.yml`, `pages.yml`) set `cancel-in-progress: false`.
- **Truthful Canceled-Job & Matrix Status**: Multi-OS matrices set `strategy.fail-fast: false`, every job defines `timeout-minutes`, required failures never use `continue-on-error: true` or shell failure swallowing, and test result publishers guard with `!cancelled() && (success() || failure())` so canceled jobs never post misleading check runs.
- **Fresh Caches & Traceable Release Artifacts**: The E2E `.vscode-test` cache key hashes both `package-lock.json` and `.vscode-test.js` with zero fallback `restore-keys` so cache misses download cleanly without stale binaries, and `release.yml` binds its candidate artifact to `release-candidate-${{ github.sha }}` with explicit `--expected-commit` verification.
- **Split-Job Pages Deployment (`pages.yml`)**: Documentation builds run in an unprivileged `build` job (`contents: read`) that uploads the `github-pages` artifact, while a separate `deploy` job (`needs: build`) holds `pages: write` and `id-token: write` to run `actions/deploy-pages`.
  Separating these jobs prevents back-to-back artifact metadata lookup race conditions and isolates Pages OIDC tokens from Python dependency installation.
- **Dry-Run-Safe Pages Triggers (`pages.yml`)**: Because `release.yml` creates GitHub Releases with `GITHUB_TOKEN` (which suppresses `on: release` triggers), `pages.yml` listens to `workflow_run` for `📦 Create Release` and runs a read-only `check-trigger` gate (`contents: read`, `actions: read`).
  The gate confirms the `🚀 Ensure GitHub Release` step succeeded before running `build` and `deploy`, automatically skipping `dry_run: true` runs while keeping manual `workflow_dispatch` on `main` available.
- **Combined Marketplace + Open VSX Badge (`badges.yml`)**: Runs daily on `main` (and via `workflow_dispatch`) using `scripts/update-download-badge.js` to sum VS Code Marketplace (`install + updateCount`) and Open VSX (`downloadCount`) downloads, publishing `downloads.json` solely to the orphan `badges` branch via `GITHUB_TOKEN` so `main` history stays clean.

---

## 📦 Packaging

To verify that the built VSIX package contains only expected files, includes every resource declared in `package.json`, doesn't leak secrets, and doesn't exceed maximum size limitations:

```bash
npm run verify:vsix
```

### Validating Bundled Resources & Clean-Profile Installation

To confirm the packaged `.vsix` runs independently of the source tree (including icons, JSON schemas, TextMate grammar, offline `assets/vendor/chart.umd.min.js`, walkthrough media, `assets/vscode_behave_formatter.py`, `assets/vscode_pytest_bdd_collector.py`, and `assets/vscode_pytest_bdd_reporter.py`), install it into a clean isolated VS Code profile (for example under a directory containing spaces):

```bash
npx vsce package --out /tmp/gherkin-powertools.vsix
code --user-data-dir "/tmp/clean profile/user data" --extensions-dir "/tmp/clean profile/my extensions" --install-extension /tmp/gherkin-powertools.vsix --force
code --user-data-dir "/tmp/clean profile/user data" --extensions-dir "/tmp/clean profile/my extensions" --list-extensions --show-versions
```

Automated coverage for packaged VSIX archives, missing-asset fallbacks (`resolveBundledBehaveFormatter`, `resolveBundledChartJsUri`), paths with spaces, and isolated profile installation lives in `src/test/suite/packagedResourcesValidation.test.ts`.

### Clean & Reproducible Builds

Release builds run from a clean checkout using locked dependencies (`npm ci`) with npm caching disabled (`use-cache: 'false'` in `.github/workflows/release.yml`) so ambient caches and undeclared local packages cannot influence packaged output.
To validate lockfile integrity, record exact toolchain versions (`node`, `npm`, `python`, `esbuild`, `typescript`, `vsce`), and verify zero undeclared external bundle `require()` dependencies locally:

```bash
npm run check:reproducible-build
```

To execute two consecutive clean production VSIX builds in an isolated fresh environment with clean temporary npm caches and compare every archived entry byte-for-byte:

```bash
npm run verify:reproducible-build
```

**Nondeterministic VSIX Metadata Explained**: Two clean builds from the same commit produce 100% byte-identical decompressed file payloads across all 39 archived entries, verified by a deterministic canonical `contentDigest` recorded alongside toolchain versions in `provenance.json`.
The outer `.vsix` container SHA-256 can still differ across runs or operating systems because `@vscode/vsce` (`yazl`) stamps wall-clock DOS `mtime` timestamps into ZIP headers for freshly generated files (`extension/dist/extension.js`, `[Content_Types].xml`, `extension.vsixmanifest`) and writes non-deterministic async entry order.
Cross-OS builds also differ in ZIP `versionMadeBy`, file-mode attributes, and Git checkout line endings (`CRLF` vs `LF`) when `core.autocrlf` differs across platforms.
Comparing both `contentDigest` and per-entry SHA-256 digests isolates real functional drift from benign ZIP container metadata.

To create a local `.vsix` file for distribution or local testing:

```bash
npx vsce package --no-dependencies
```

This will generate a `vscode-gherkin-powertools-x.x.x.vsix` file in the root directory.

### Release Candidate Build & Smoke Testing

Before publishing any release, freeze features on a clean commit, build the candidate VSIX from that recorded SHA, install the exact packaged `.vsix` into a clean isolated VS Code profile, and verify its cryptographic identity:

```bash
# 1. Build RC from a clean recorded git commit (writes VSIX, provenance.json, checksums.txt, release_notes.md)
node scripts/smoke-test-release-candidate.js --mode build --out-dir /tmp/rc-candidate

# 2. Install the exact VSIX in an isolated profile and run smoke checks (writes hash-bound smoke-test-report.json)
node scripts/smoke-test-release-candidate.js --mode smoke --artifact-dir /tmp/rc-candidate --expected-commit "$(git rev-parse HEAD)" --write-report

# 3. Verify unambiguous final artifact identity (read-only check enforced in CI via release-quality-gate.js --require-smoke-report; shorthand: npm run verify:rc)
node scripts/smoke-test-release-candidate.js --mode verify --artifact-dir /tmp/rc-candidate --expected-commit "$(git rev-parse HEAD)"
```

- **Rebuild / Retest Discipline**: Rebuilding a candidate automatically invalidates any previous `smoke-test-report.json`. Any commit mismatch (`STALE_COMMIT`), VSIX hash mismatch (`STALE_ARTIFACT_HASH`), or outdated smoke report (`STALE_SMOKE_REPORT`) fails verification and blocks the release gate until the newly built `.vsix` passes smoke testing.
- **Automated Coverage**: `src/test/suite/releaseCandidateSmokeTesting.test.ts` covers normal RC build/install/smoke verification, failed smoke tests, candidate rebuild invalidation, and stale artifact rejection without leaving inconsistent state.
- **Release Rollback & Recovery**: For stop-publish steps, post-release regression triage, verified previous-version installation (`v1.8.9`), Git-tag rebuild fallbacks, and forward corrective patch releases (`v1.9.1`), see `docs/release_recovery.md` and run `npm run check:recovery`.

---

## 🤝 Submitting a Pull Request

<br>

**ℹ️ NOTE:** *If you are planning a large feature or significant architectural change, please open an Issue or Discussion first to align with the project maintainers before writing code. Please use our structured Issue Forms to report bugs, performance problems, or feature requests before starting.*

<br>

1. Fork the repository.
2. Create a new branch for your feature or bug fix: `git checkout -b feature/my-new-feature`
3. Commit your changes: `git commit -m 'Add some feature'`
4. Push to the branch: `git push origin feature/my-new-feature`
5. Open a Pull Request against the `main` branch.

Code reviews will be conducted on all submissions.

## 🚀 Release Preparation Process

To ensure high-quality, secure releases, we use an explicit two-step release architecture that decouples unprivileged compilation from privileged publication.

1. **Prepare the Release locally**:
   - Update the version in `package.json` (e.g. from `1.8.4` to `1.8.5`).
   - Run `npm install` to update `package-lock.json`.
   - Add a new section in `CHANGELOG.md` with the exact header `## [1.8.5]`.
   - Commit and push these changes to `main`. *(Note: pushing to main no longer triggers an automatic release).*

2. **Trigger the Release Workflow**:
   - Go to the **Actions** tab in the GitHub repository.
   - Select the **📦 Create Release** workflow on the left.
   - Click **Run workflow**.
   - By default, **Dry Run** is checked. You can run this first to safely validate the build, tests, and signatures without publishing.
   - To officially publish, **uncheck "Dry Run"** and run the workflow.

3. **What happens automatically (Mandatory Release Quality Gate)**:
   - **`build-and-validate` (unprivileged, no cache)**:
     Compiles and bundles the extension (`setup-build` with `use-cache: 'false'`), provisions isolated Python `3.13` Behave and `pytest-bdd` virtualenvs, and runs `typecheck`, `lint`, `check:config`, `check:test-quality`, `check:release-gate`, `check:reproducible-build`, `check:ci-reliability`, `check:release-notes`, `check:media`, `check:marketplace`, `check:recovery`, `check:workflows`, `check:security`, `npm audit --omit=dev --audit-level=high`, `check:deps`, `test:analytics`, `test`, `test:stable`, and `test:e2e`.
     It then builds and smoke-tests the standalone CLI across both Behave and `pytest-bdd` fixtures (including SARIF 2.1.0 output), packages and audits the `.vsix` (`vsce package`, `verify:vsix`), generates cryptographic provenance and changelog notes (`scripts/verify-release-candidate.js`), runs strict isolated-profile VSIX smoke testing (`scripts/smoke-test-release-candidate.js --mode smoke --require-vscode-cli --write-report`), and uploads `*.vsix`, `provenance.json`, `checksums.txt`, `release_notes.md`, and `smoke-test-report.json` with `if-no-files-found: error`.
   - **`python-bdd-matrix` (unprivileged, `contents: read`, `fail-fast: false`)**:
     Runs `npm run test:python-matrix` across all 4 mandatory OS/toolchain legs (`ubuntu-latest` and `windows-latest` × minimum Python `3.10` and current Python `3.13` Behave + `pytest-bdd` pairs) and uploads SHA-bound JSON attestations via `scripts/release-quality-gate.js --mode record-matrix`.
   - **`release-quality-gate` (unprivileged, `if: always()`)**:
     Independently runs `scripts/release-quality-gate.js --mode gate --require-smoke-report --require-matrix-reports --matrix-reports-dir ...` without `npm ci` to verify every required upstream job (`build-and-validate`, `python-bdd-matrix`) succeeded (blocking `failure`, `cancelled`, `skipped`, or missing status).
     It also verifies that `release.yml` contains zero failure-ignoring bypasses (`continue-on-error: true`, `|| true`, `; true`, `set +e`), that all 4 mandatory Python BDD matrix attestations match the exact candidate SHA, and that every required release candidate artifact (`*.vsix`, `provenance.json`, `checksums.txt`, `release_notes.md`, `smoke-test-report.json`) is present, non-empty, version-matched, and SHA-256 verified.
   - **`publish` (privileged, gated on `needs: [build-and-validate, python-bdd-matrix, release-quality-gate]`)**:
     Cannot run unless `build-and-validate`, `python-bdd-matrix`, and `release-quality-gate` all succeed.
     Re-verifies artifact provenance (`scripts/verify-publish-artifact.js`), enforces `refs/heads/main` for live publishes (`dry_run=false`), and creates the Git Tag, GitHub Release, and VSIX asset upload.

4. **Branch Protection & Ruleset Alignment (`main`)**:
   - The `Core Integrity Governance` ruleset on `main` enforces pull request review, code owner approval, review thread resolution, and non-fast-forward / deletion protection.
   - When configuring required status checks in the repository ruleset for `main`, require the core PR checks from `lint.yml` (`Lint & Compile`) and `test.yml` (`Run Tests (ubuntu-latest)`, `Run Current Stable VS Code Compat (ubuntu-latest)`, `Python BDD Minimum Matrix (ubuntu-latest)`) so failing quality gates block merges before a release can be cut.
   - Run `npm run check:release-gate` locally (also enforced automatically in `lint.yml` and `release.yml`) whenever modifying release scripts or `.github/workflows/release.yml`.

5. **Mandatory Manual Release Checks (Pre-Publish Sign-Off)**:
   Automated gates cannot observe interactive host UX or external Marketplace state. Before running `Create Release` with `dry_run=false`, a maintainer must explicitly verify:
   - **Interactive Debugging Smoke Check**: Launch at least one Behave scenario and one `pytest-bdd` scenario with a Python breakpoint via VS Code Debug (`ms-python.debugpy` / `ms-python.python`) in a real workspace and confirm the debugger stops, resumes, and reconciles status in the Execution Inspector.
   - **Clean-Room VSIX Install & Upgrade Check**: Install the candidate `.vsix` from the dry-run artifact in an isolated VS Code profile (both clean install and upgrade from the previous published version) and confirm settings migration, activation, and zero unexpected console errors.
   - **Marketplace & Release Notes Visual Review**: Confirm `README.md`, `CHANGELOG.md`, screenshots/icons, and generated `release_notes.md` render cleanly with accurate version numbers and no broken links.
   - **Explicit Dry-Run Verification**: Run the **Create Release** workflow with `dry_run=true` first and inspect the passing `release-quality-gate` summary and candidate SHA-256 checksum before triggering the live publish.

6. **Enhance Release Notes (Optional)**:
   - Go to the [GitHub Releases page](https://github.com/carlos-camara/vscode-gherkin-powertools/releases) and edit the generated release to add any visual demos, screenshots, or additional narrative using `.github/RELEASE_TEMPLATE.md`.
