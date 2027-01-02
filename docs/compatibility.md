# Compatibility

Gherkin PowerTools is built to run everywhere VS Code runs.

---

## Framework Compatibility

### Generic Gherkin (Supported & Tested)
The core editing features (Formatting, Semantic Folding, Native Editing Ergonomics, Structural Linting, Quick Fixes, Outline, Analytics, Highlighting) are completely framework-independent. They will work flawlessly with standard `.feature` files used by:
- Cucumber (Java, Ruby, JS, etc.)
- SpecFlow (.NET)
- Karate
- Playwright BDD
- Any framework that adheres to the standard Gherkin syntax.

### Python Behave & `pytest-bdd` (Supported & Tested)
The advanced Python BDD integrations (Go to Definition, Hover, Autocomplete, Step Generation & Refactoring, Fixture Intelligence, Native Test Explorer Execution, Debugging, Execution Inspector, Project Health Dashboard, Impact Analysis, and CLI/SARIF) support both **Python Behave** and **`pytest-bdd`**.
Framework ownership is scoped strictly per project (`auto`, `behave`, or `pytest-bdd` via `gherkinPowerTools.framework`):
- **Python Behave:** Parses `@given`, `@when`, `@then`, and `@step` decorators (`parse`, `cfparse`, `re`), executes via `python -m behave` with the bundled `VSCodeFormatter`, and preserves all legacy Behave settings and workflows.
- **Python `pytest-bdd`:** Statically resolves `@scenario` / `scenarios()` bindings, `conftest.py` fixture hierarchies, and `literal` / `parse` / `cfparse` / `re` step matchers without executing workspace code.
  Trusted `python -m pytest` collection, execution, and debugging run strictly against collected BDD `nodeid`s via the bundled `vscode_pytest_bdd_collector` and `vscode_pytest_bdd_reporter` plugins.

*Note: The extension does not provide step definitions or execution integration for Cucumber.js, SpecFlow, or other non-Python frameworks. You can use Gherkin PowerTools alongside the official Cucumber extension for those frameworks.*

---

## Environment Compatibility

`package.json` declares `"extensionKind": ["workspace"]` together with explicit
`capabilities.virtualWorkspaces` (`"limited"`) and `capabilities.untrustedWorkspaces` (`"limited"`).
In remote development hosts, VS Code runs the Extension Host directly inside the remote Linux/container
environment so filesystem probes, Python interpreter resolution, and Behave processes execute in the
remote host context while preserving `vscode-remote://` authorities and spaces across URIs.

| Environment | Support Level | Verification & Host Notes |
|---|---|---|
| **VS Code Desktop (Windows/macOS/Linux)** | Supported & CI Verified | Requires VS Code 1.93.0+. Validated on every PR across Windows, macOS, and Ubuntu unit & E2E suites (VS Code `1.93.0` + `stable`, isolated Python `3.10` minimum and `3.13` current Behave / `pytest-bdd` pairs). |
| **WSL (Windows Subsystem for Linux)** | Supported (`workspace` host) | Runs inside the WSL Extension Host with native Linux filesystem/process context. Automated tests verify remote authority, spaces, and Behave/`pytest-bdd` interpreter validation; live WSL daemon execution is not simulated on non-WSL CI runners and requires a host with WSL enabled. |
| **Remote-SSH Workspaces** | Supported (`workspace` host) | Runs inside the remote SSH Extension Host. Preserves `vscode-remote://ssh-remote+<host>` authorities and rejects mismatched local Windows drive paths (`C:\...`) with actionable guidance; live SSH execution requires an active remote SSH host. |
| **Dev Containers** | Supported (`workspace` host) | Runs inside the container Extension Host with isolated container Python/Behave/`pytest-bdd` runtimes. Live container execution requires a host with Docker/Dev Containers available. |
| **GitHub Codespaces** | Supported (`workspace` host) | Runs inside the cloud container Extension Host (`codespaces`). Uses remote `vscode.workspace.fs` and remote Python paths; live cloud container runs require a Codespaces environment. |
| **Virtual Workspaces (`vscode-vfs://`, GitHub Repositories on Desktop)** | Limited Support | Editing, formatting, linting, configuration, and static navigation work via `vscode.workspace.fs`. Behave and `pytest-bdd` collection, readiness probing, execution, and debugging are blocked cleanly because no OS process host exists. |
| **VS Code for the Web (`vscode.dev`, `github.dev` browser host)** | Unsupported | No browser-only (`browser` entry point) bundle is shipped because Behave and `pytest-bdd` execution and debugging require a Node.js Extension Host with OS process spawning. |
| **Untrusted Workspaces (Restricted Mode)** | Limited Support | Editing, formatting, linting, and static navigation remain active; Behave and `pytest-bdd` collection, readiness probing, execution, debugging, and workspace file writes require Workspace Trust. |

### Workspace Trust & Restricted Mode Policy

Gherkin PowerTools declares `capabilities.untrustedWorkspaces.supported: "limited"` and restricts
`gherkinPowerTools.behave.execution`, `gherkinPowerTools.behave.localExecutable`,
`gherkinPowerTools.behave.additionalArguments`, `gherkinPowerTools.pytest.rootDir`,
`gherkinPowerTools.pytest.configFile`, `gherkinPowerTools.pytest.pythonInterpreter`, and
`gherkinPowerTools.pytest.additionalArguments` in `package.json`.
Workspace Trust is enforced consistently at command boundaries, webview message handlers, and backend services:

- **Allowed in Restricted Mode (read-only and single-buffer editing):** Gherkin parsing, syntax highlighting,
  formatting, real-time linting, anti-pattern inspection, Go to Definition, Hover, References, IntelliSense,
  in-memory single-document safe Quick Fixes (`missing-colon`, `invalid-keyword`, `scenario-with-examples`,
  table and Examples column edits), read-only Project Health Dashboard views, and read-only Execution Inspector
  views/exports.
- **Blocked in Restricted Mode (command, webview, and backend):** Behave and `pytest-bdd` collection, readiness
  probing, test execution, and debugging (`run*`, `debug*`, `testExplorerEditAndRun`, native Test Explorer runs
  and trusted `pytest --collect-only` refreshes, and Execution Inspector rerun/debug messages), Python step
  definition generation (`createStepDefinition`, `batchCreateStepDefinitions`, Health Dashboard `autoFix`),
  cross-file refactoring (`refactor.extractStep`, `refactor.renameStep`), workspace suppression writes
  (`.gherkin-pt-suppressions.json`), onboarding configuration writes (`.vscode/settings.json`,
  `.gherkin-powertoolsrc.json`), workspace settings migrations, and execution overrides from
  `.gherkin-powertoolsrc.json`.
- **Dynamic Trust Grant:** When you trust the workspace during a session (`onDidGrantWorkspaceTrust`),
  deferred workspace migrations run, restricted project execution settings reload automatically, open Gherkin
  diagnostics refresh, and any open Execution Inspector panel updates live.

---

## Python BDD Framework & Toolchain Matrix

Gherkin PowerTools distinguishes **static detection** from **verified runtime support** (`src/utils/toolchainMatrix.ts`).
Detecting a framework or dependency file in a repository does **not** imply blanket compatibility with arbitrary or unpinned versions, and Gherkin PowerTools **never auto-installs Python packages**.

### Pinned Compatible Combinations

| Ecosystem | Implementation Stage | Tier | Python | Runner / Plugin Pair | Notes |
|---|---|---|---|---|---|
| **Behave** | Active & Supported | Minimum | `3.10.0` (legacy `3.8`–`3.9` EOL) | `behave==1.2.6` | Legacy Behave baseline on actively maintained Python 3.10+ (CI verified in `python-bdd-minimum-matrix`). |
| **Behave** | Active & Supported | Current | `3.13.17` | `behave==1.3.3` | Verified live runtime with Cucumber Expressions & Tag Expressions v2 (CI verified across Ubuntu, macOS, and Windows). |
| **pytest-bdd** | Active & Supported | Minimum | `3.10.0` | `pytest==8.3.5` + `pytest-bdd==8.1.0` | Pinned `pytest 8.x` pair (`gherkin-official==29.0.0`); CI verified in `python-bdd-minimum-matrix`; Python 3.9 is upstream EOL. |
| **pytest-bdd** | Active & Supported | Current | `3.13.17` | `pytest==9.2.0` + `pytest-bdd==9.0.1` | Pinned `pytest 9.x` pair (`gherkin-official>=29.0.0`); CI verified across Ubuntu, macOS, Windows, and Current Stable VS Code. |

- **Detection vs. Support:**
  - **Behave** and **`pytest-bdd`** are both actively supported end-to-end across static editing, Test Explorer, execution, debugging, Execution Inspector, Health Dashboard, Impact Analysis, and CLI, strictly scoped per project root.
  - CI provisions separate isolated virtualenvs (`GHERKIN_PT_BEHAVE_PYTHON` and `GHERKIN_PT_PYTEST_BDD_PYTHON`) from `src/test/fixtures/toolchain-matrix/` so mixed Behave + `pytest-bdd` workspaces are validated against real pinned pairs rather than unpinned packages or fabricated results.
  - Plain `pytest` installations without `pytest-bdd` are explicitly distinguished (`missing_pytest_bdd`) and are not treated as supported BDD projects.
  - Mismatched major pairs (for example `pytest 9.x` paired with `pytest-bdd 8.1.0`) and conflicting BDD plugins (`pytest-gherkin`, `pytest-bdd-ng`) are classified as `incompatible_pair` rather than falling back silently.
- **Additional Requirements:**
  - **Python Extension:** Required **only** for Debugging features in the Test Explorer (`ms-python.python`).
  - **Trusted Explicit Runtime Readiness Probe (`src/frameworks/pytestBddReadiness.ts`):** Availability and version checks for `pytest` and `pytest-bdd` run **only** during trusted explicit runtime operations
    (such as **Diagnose Workspace** on a `pytest-bdd` project or explicit readiness validation) inside the selected Python interpreter (`pytest.pythonInterpreter` -> `ms-python.python` -> local venv -> PATH fallback).
    The probe inspects `importlib.metadata` with the workspace directory removed from `sys.path` so workspace modules are never imported, spawns zero processes in Restricted Mode,
    distinguishes missing `pytest`, missing `pytest-bdd`, unsupported versions, and incompatible pairs, and **never** runs `pip install`.
  - **Offline Environments:** Evaluation runs purely from local interpreter metadata with zero network requests. When a tool is missing offline, install pinned wheels from a local wheelhouse (`pip install --no-index --find-links <dir> ...`) or select a pre-provisioned virtual environment.

### Upstream Licenses & Lifecycle

| Component | License | Pinned Minimum | Pinned Current | Lifecycle Summary |
|---|---|---|---|---|
| **Python** | `PSF-2.0` | `3.10.0` | `3.13.17` | 5-year PEP release cycle; Python 3.8 (EOL Oct 2024) and 3.9 (EOL Oct 2025) are unsupported for `pytest-bdd` and legacy-only for Behave. |
| **behave** | `BSD-2-Clause` | `1.2.6` | `1.3.3` | `1.2.6` (2018) legacy baseline; `1.3.3` (Sep 2025) current stable line for modern Python 3.x. |
| **pytest** | `MIT` | `8.3.5` | `9.2.0` | `pytest 8.x` (2024–2025) targets Python 3.8+/3.9+; `pytest 9.x` (Nov 2025+) requires Python 3.10+ and removed deprecated 8.x APIs. |
| **pytest-bdd** | `MIT` | `8.1.0` | `9.0.1` | `8.1.0` pairs with `pytest 8.x` and `gherkin-official 29.x`; `9.0.1` requires Python `>=3.10`, `pytest >=7.0`, and `gherkin-official >=29.0`. |
| **gherkin-official** | `MIT` | `29.0.0` | `29.0.0+` | Official Cucumber Gherkin parser dependency of `pytest-bdd 8.x`/`9.x`. |
| **@cucumber/gherkin** | `MIT` | `42.0.1` | `42.0.1` | Bundled TypeScript/JavaScript parser powering Gherkin PowerTools editing, linting, and CLI. |

## Standalone CLI Requirements

- **Node.js Engine:** The `@carlos-camara/gherkin-pt` CLI executable requires **Node.js >= 18.0.0** (bundled with `esbuild` `target: 'node18'`).
- **Supported OS:** Windows, macOS, and Linux. No native dependencies are required.

## Minimum Supported VS Code Compatibility (`^1.93.0`)

- **Declared Minimum & API Surface:** `package.json` declares `"engines": { "vscode": "^1.93.0" }`, compiles against `"@types/vscode": "~1.93.0"`, and uses zero proposed APIs (`enabledApiProposals` is absent).
  Every `vscode.*` API called across `src/` is a stable API available in VS Code `1.93.0` and newer.
- **Bundled Runtime Target:** `esbuild.js` compiles `dist/extension.js` with `target: 'node20'` (matching the Node.js 20 Extension Host runtime shipped in VS Code `1.93.0`) and bundles all third-party runtime dependencies with zero unbundled `node_modules` `require()` calls.
- **Continuous Minimum-Version Verification:** Both `.vscode-test.js` test profiles (`unitTests` and `e2eTests`) pin `version: '1.93.0'` across Ubuntu, macOS, and Windows in CI.
  `src/test/suite/minVscodeCompatibility.test.ts` validates manifest alignment, bundle syntax parsing on the live VS Code `1.93.0` runtime, clean activation and command registration, native Testing and Execution Inspector runs, and safe failure-path recovery.
- **Current Stable VS Code Validation (`npm run test:stable`):** `.vscode-test.js` also defines a `stableCompatTests` profile targeting `version: 'stable'`, wired into both `.github/workflows/test.yml` (`stable-compat`) and `.github/workflows/release.yml`.
  It runs the critical compatibility, theme, Execution Inspector webview, state-machine, Scenario Outline, cross-platform, Workspace Trust, native `GherkinTestController`, `pytest-bdd` adapter, mixed-workspace platform matrix, Behave regression guard, and multi-framework UX/accessibility suites against the latest stable VS Code release.
- **Installation & Upgrade Compatibility (`v1.8.9` -> `v1.9.0`):** Zero supported `v1.8.9` settings or commands are removed (`package.json` preserves all settings, commands, and all 4 project config aliases: `.gherkin-powertoolsrc.json`, `.gherkin-powertoolsrc`, `.gherkin.json`, `.gherkin`).
  `migrateLegacyExecutionSettings()` migrates deprecated `behave.command` across Global, Workspace, and multi-root `WorkspaceFolder` scopes without overwriting an existing `behave.execution` setting or deleting `behave.command` if a write fails, and defers workspace/folder migrations in Restricted Mode.
  `MetricsHistory` migrates legacy `v0` snapshot arrays, preserves `v1` history, and archives corrupted state safely; Execution Inspector and Project Health Dashboard persisted view states degrade cleanly when absent or version-mismatched.
  Verified via isolated-profile VSIX installation (`scripts/smoke-test-release-candidate.js --require-vscode-cli`) on VS Code `1.93.0` plus `src/test/suite/installUpgradeValidation.test.ts`.
- **End-to-End Release Acceptance:** `src/test/suite/releaseAcceptanceE2e.test.ts` validates representative real Python Behave and `pytest-bdd` projects end-to-end across discovery, formatting, live execution (pass, failure, skip, and Scenario Outline rows), debug launch, and mid-run cancellation.
  It also verifies Execution Inspector view models and sanitized exports, isolated Health Dashboard analytics, standalone CLI SARIF/stats output across both frameworks, multi-root isolation, untrusted workspaces, and missing-executable failure recovery on the active release candidate.

## Workspace Constraints

- **Multi-Root Workspaces:** Supported. Configuration settings in `.vscode/settings.json` apply to their specific workspace folders.
- **Paths with Spaces / Unicode Paths:** Supported. The extension uses native URI parsing and segment-level UTF-8 percent-encoding normalization (`src/utils/uriCanonicalizer.ts`) so raw paths, unencoded Unicode URIs, and percent-encoded URIs canonicalize identically across platforms while preserving case sensitivity rules.
- **Case-Insensitive & Case-Sensitive File Systems:** Supported. `ResourceIdentity` (`src/utils/uriCanonicalizer.ts`) enforces strict case sensitivity on Linux (`linux`) and all remote/virtual schemes (`vscode-remote://`, `vscode-vfs://`).
  On Windows (`win32`), it applies case-insensitive drive and Unicode folding (`C:\`, `file:///C:/`, `file:///c%3a/`, and UNC hosts), and on macOS (`darwin`) it probes volume-level APFS case sensitivity.
- **Cross-Platform CI Matrix & Regression Suite:** Every pull request runs the full Extension Host unit/integration suite (`.github/workflows/test.yml`, plus standalone CLI smoke tests) and E2E UI tests (`.github/workflows/e2e.yml`) across `ubuntu-latest`, `macos-latest`, and `windows-latest`.
  Dedicated regression suites (`crossPlatformRegression.test.ts`, `resourceIdentity.test.ts`, `processExecutionSecurity.test.ts`, and `remoteWorkspaceCompatibility.test.ts`) verify Windows drives and UNC hosts, macOS APFS volume case semantics, Linux case variants, `cp.spawn` argv quoting round-trips, CRLF/LF/BOM formatting, and failure recovery.
- **Monorepos:** Supported. Configure `gherkinPowerTools.behave.stepGlobs` to point to all sub-directories where steps reside.
- **Large Workspaces:** Supported. The AST parser and file system watchers are deferred and operate in the background. Ensure `gherkinPowerTools.behave.ignoreGlobs` correctly ignores virtual environments to prevent parsing timeouts.
- **Massive Documents:** Supported but limited. While typical `.feature` files parse instantly (`<20ms`), auto-generated files exceeding `1MB` or `10,000 scenarios` will cause brief Extension Host UI blocking during parsing. Limit manual editing of generated files over 2MB.

## Gherkin Dialects

- **Language Support:** Supported & Tested. The semantic parser automatically adapts to 70+ languages (e.g. Spanish `Dado`, French `Soit`) via the `# language: <lang>` header.
