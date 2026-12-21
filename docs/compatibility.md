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

### Python Behave (Supported & Tested)
The advanced integrations (Go to Definition, Hover, Autocomplete, Step Generation, Test Explorer Execution, Debugging) are **exclusively designed for Python Behave**.
- The extension parses `@given`, `@when`, `@then`, and `@step` Python decorators.
- The extension runs tests by spawning the `behave` process.

*Note: The extension does not provide step definitions or execution integration for Cucumber.js, SpecFlow, or other frameworks. You can use Gherkin PowerTools alongside the official Cucumber extension for those frameworks.*

---

## Environment Compatibility

`package.json` declares `"extensionKind": ["workspace"]` together with explicit
`capabilities.virtualWorkspaces` (`"limited"`) and `capabilities.untrustedWorkspaces` (`"limited"`).
In remote development hosts, VS Code runs the Extension Host directly inside the remote Linux/container
environment so filesystem probes, Python interpreter resolution, and Behave processes execute in the
remote host context while preserving `vscode-remote://` authorities and spaces across URIs.

| Environment | Support Level | Verification & Host Notes |
|---|---|---|
| **VS Code Desktop (Windows/macOS/Linux)** | Supported & CI Verified | Requires VS Code 1.93.0+. Validated on every PR across Windows, macOS, and Ubuntu unit & E2E suites. |
| **WSL (Windows Subsystem for Linux)** | Supported (`workspace` host) | Runs inside the WSL Extension Host with native Linux filesystem/process context. Automated tests verify remote authority, spaces, and interpreter validation; live WSL daemon checks require a host with WSL enabled. |
| **Remote-SSH Workspaces** | Supported (`workspace` host) | Runs inside the remote SSH Extension Host. Preserves `vscode-remote://ssh-remote+<host>` authorities and rejects mismatched local Windows drive paths (`C:\...`) with actionable guidance. |
| **Dev Containers** | Supported (`workspace` host) | Runs inside the container Extension Host with isolated container Python/Behave runtimes. Live container execution requires a host with Docker/Dev Containers available. |
| **GitHub Codespaces** | Supported (`workspace` host) | Runs inside the cloud container Extension Host (`codespaces`). Uses remote `vscode.workspace.fs` and remote Python paths. |
| **Virtual Workspaces (`vscode-vfs://`, GitHub Repositories on Desktop)** | Limited Support | Editing, formatting, linting, configuration, and static navigation work via `vscode.workspace.fs`. Behave execution and debugging are blocked cleanly because no OS process host exists. |
| **VS Code for the Web (`vscode.dev`, `github.dev` browser host)** | Unsupported | No browser-only (`browser` entry point) bundle is shipped because Behave execution and debugging require a Node.js Extension Host with OS process spawning. |
| **Untrusted Workspaces (Restricted Mode)** | Limited Support | Editing, formatting, linting, and static navigation remain active; Behave execution, debugging, and workspace file writes require Workspace Trust. |

### Workspace Trust & Restricted Mode Policy

Gherkin PowerTools declares `capabilities.untrustedWorkspaces.supported: "limited"` and restricts
`gherkinPowerTools.behave.execution`, `gherkinPowerTools.behave.localExecutable`, and
`gherkinPowerTools.behave.additionalArguments` in `package.json`.
Workspace Trust is enforced consistently at command boundaries, webview message handlers, and backend services:

- **Allowed in Restricted Mode (read-only and single-buffer editing):** Gherkin parsing, syntax highlighting,
  formatting, real-time linting, anti-pattern inspection, Go to Definition, Hover, References, IntelliSense,
  in-memory single-document safe Quick Fixes (`missing-colon`, `invalid-keyword`, `scenario-with-examples`,
  table and Examples column edits), read-only Project Health Dashboard views, and read-only Execution Inspector
  views/exports.
- **Blocked in Restricted Mode (command, webview, and backend):** Behave test execution and debugging
  (`run*`, `debug*`, `testExplorerEditAndRun`, native Test Explorer runs, and Execution Inspector rerun/debug
  messages), Python step definition generation (`createStepDefinition`, `batchCreateStepDefinitions`,
  Health Dashboard `autoFix`), cross-file refactoring (`refactor.extractStep`, `refactor.renameStep`),
  workspace suppression writes (`.gherkin-pt-suppressions.json`), onboarding configuration writes
  (`.vscode/settings.json`, `.gherkin-powertoolsrc.json`), workspace settings migrations, and execution overrides
  from `.gherkin-powertoolsrc.json`.
- **Dynamic Trust Grant:** When you trust the workspace during a session (`onDidGrantWorkspaceTrust`),
  deferred workspace migrations run, restricted project execution settings reload automatically, open Gherkin
  diagnostics refresh, and any open Execution Inspector panel updates live.

---

## Python & Behave Requirements

- **Python Versions:** Tested and supported on Python 3.8 through 3.13.
- **Behave Versions:** Tested and supported on Behave 1.2.6+.
- **Python Extension:** Required **only** for Debugging features in the Test Explorer (`ms-python.python`).
- **Behave Executable:** Required **only** for test execution from the Test Explorer (`pip install behave`). The extension can execute Behave via system PATH, Poetry, Pipenv, or explicit virtual environment paths.

## Standalone CLI Requirements

- **Node.js Engine:** The `@carlos-camara/gherkin-pt` CLI executable requires **Node.js >= 18.0.0** (bundled with `esbuild` `target: 'node18'`).
- **Supported OS:** Windows, macOS, and Linux. No native dependencies are required.

## Minimum Supported VS Code Compatibility (`^1.93.0`)

- **Declared Minimum & API Surface:** `package.json` declares `"engines": { "vscode": "^1.93.0" }`, compiles against `"@types/vscode": "~1.93.0"`, and uses zero proposed APIs (`enabledApiProposals` is absent).
  Every `vscode.*` API called across `src/` is a stable API available in VS Code `1.93.0` and newer.
- **Bundled Runtime Target:** `esbuild.js` compiles `dist/extension.js` with `target: 'node20'` (matching the Node.js 20 Extension Host runtime shipped in VS Code `1.93.0`) and bundles all third-party runtime dependencies with zero unbundled `node_modules` `require()` calls.
- **Continuous Minimum-Version Verification:** Both `.vscode-test.js` test profiles (`unitTests` and `e2eTests`) pin `version: '1.93.0'` across Ubuntu, macOS, and Windows in CI.
  `src/test/suite/minVscodeCompatibility.test.ts` validates manifest alignment, bundle syntax parsing on the live VS Code `1.93.0` runtime, clean activation and command registration, native Testing and Execution Inspector runs, and safe failure-path recovery.
- **Current Stable VS Code Validation (`npm run test:stable`):** `.vscode-test.js` also defines a `stableCompatTests` profile targeting `version: 'stable'`, wired into `.github/workflows/test.yml` (`stable-compat`).
  It runs the critical compatibility, theme, Execution Inspector webview, state-machine, Scenario Outline, cross-platform, Workspace Trust, and native `GherkinTestController` suites (`79` tests) against the latest stable VS Code release.
  Verified on `2026-12-21` against **VS Code `1.151.1`** (`Node 24.22.3`, `Electron 43.8.13`, `win32/x64`): `79 passing`.
- **Installation & Upgrade Compatibility (`v1.8.8` -> `v1.8.9`):** Zero supported `v1.8.8` settings or commands are removed (`package.json` preserves all 25 settings, all 24 commands, and all 4 project config aliases: `.gherkin-powertoolsrc.json`, `.gherkin-powertoolsrc`, `.gherkin.json`, `.gherkin`).
  `migrateLegacyExecutionSettings()` migrates deprecated `behave.command` across Global, Workspace, and multi-root `WorkspaceFolder` scopes without overwriting an existing `behave.execution` setting or deleting `behave.command` if a write fails, and defers workspace/folder migrations in Restricted Mode.
  `MetricsHistory` migrates legacy `v0` snapshot arrays, preserves `v1` history, and archives corrupted state safely; Execution Inspector view state degrades cleanly when absent or version-mismatched.
  Verified on `2026-12-21` via isolated-profile VSIX install (`v1.8.8` -> candidate `v1.8.9` -> uninstall -> reinstall -> clean install) on VS Code `1.93.0` plus `src/test/suite/installUpgradeValidation.test.ts`.
- **End-to-End Release Acceptance (`DEV-011`):** `src/test/suite/releaseAcceptanceE2e.test.ts` validates a representative real Python Behave project (`Python 3.13.17`, `Behave 1.3.3`) end-to-end across discovery, formatting, live execution (pass, failure, skip, and Scenario Outline rows), debug launch, and mid-run cancellation.
  It also verifies Execution Inspector view models and Markdown export, isolated Health Dashboard analytics, standalone CLI SARIF/stats output, multi-root isolation, untrusted workspaces, and missing-executable failure recovery on the verified `v1.8.9` candidate VSIX.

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
