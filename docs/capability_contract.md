# Capability Contract

Gherkin PowerTools consists of two interfaces that share a unified Workspace Intelligence Engine:
1. **VS Code Extension** (`carloscamara.vscode-gherkin-powertools`)
2. **Standalone CLI** (`@carlos-camara/gherkin-pt`)

This matrix details exactly which capabilities are shared, which are exclusive to VS Code's UX, and which are exclusive to the CLI environment.

## Conformance Matrix

| Capability | Classification | Description |
|---|---|---|
| **Parsing** | 🟢 Shared Engine | Both interfaces use the exact same AST parser (`src/parser.ts`) to build the document tree. |
| **Formatting** | 🟢 Shared Engine | Both interfaces use the exact same formatting rules and logic (`src/formatter.ts`). |
| **Configuration** | 🟢 Shared Engine | Both interfaces read `.gherkin-powertoolsrc.json` and profiles through the same core configuration service (VS Code additionally layers Workspace/User settings on top of profiles). |
| **Native Framework Config** | 🟢 Shared Engine | Both interfaces discover Behave (`behave.ini`, `.behaverc`, `setup.cfg`, `pyproject.toml`) and `pytest-bdd` (`pyproject.toml`, `pytest.ini`, `setup.cfg`, `tox.ini`, `bdd_features_base_dir`) statically without executing workspace Python. |
| **Suppression Ledger** | 🟢 Shared Engine | Both interfaces respect `.gherkin-pt-suppressions.json` (CLI can override via `--no-suppressions`). |
| **Globs & Scoped Discovery** | 🟢 Shared Engine | Both interfaces evaluate `behave.stepGlobs`, `featureRoots`, and scoped `pytest-bdd` `@scenario`/`scenarios()` bindings and `conftest.py` fixture graphs (VS Code resolves via `vscode.workspace.findFiles`; standalone CLI resolves via `fast-glob`). |
| **Dialects** | 🟢 Shared Engine | Both interfaces support 70+ localized Gherkin dialects exactly the same way. |
| **Anti-Pattern Analysis** | 🟢 Shared Engine | `analyze` CLI command and Gherkin Health Dashboard use the same `AntiPatternEngine` and framework ownership routing (surfacing explicit `static-analysis-completeness` notices for dynamic `pytest-bdd` constructs). |
| **Project Statistics** | 🟢 Shared Engine | `stats` CLI command and Gherkin Health Dashboard calculate identical metrics. |
| **Syntax Linting** | 🟡 VS Code UX | Real-time `missing-colon`, syntax squiggles, `Scenario Outline` `Examples:` column validation (`missing-example-column` / `unused-example-column`), and cross-keyword undefined step Quick Fixes (`Change keyword to '...'`) as you type. |
| **Native Editor, Grammar & Folding** | 🟡 VS Code UX | Built-in TextMate grammar (with embedded JSON/XML DocStrings), on-type table auto-alignment (`\|` / `Enter`), `#` line comments (`Ctrl+/`), auto-closing/surrounding pairs, smart auto-indentation, and AST semantic folding across 70+ dialects. |
| **IntelliSense & Inlay Hints** | 🟡 VS Code UX | Context-aware step completion, `@tag` / `@fixture.*` autocompletion (`@`), `<placeholder>` completion, and inline Python parameter name inlay hints. |
| **Navigation (Hover / Def)** | 🟡 VS Code UX | Step tooltips, Scenario Outline row previews, and `F12` Go to Definition for Behave steps/`environment.py` hooks and `pytest-bdd` bindings/`conftest.py` fixtures. |
| **Refactoring** | 🟡 VS Code UX | Rename Step (`F2`) and Extract Step Code Actions (scoped per framework ownership). |
| **Impact Analysis** | 🟡 VS Code UX | Blast Radius CodeLenses on Python step definitions and `pytest-bdd` fixture dependency graphs. |
| **Test Explorer** | 🟡 VS Code UX | Visual test execution and debugging for Behave and `pytest-bdd` (trusted collection, exact BDD `nodeid` selection, ordinary pytest isolation), smart `Examples:` grouping, inherited `TestTag` filtering, live step tracking, and inline step duration badges. |
| **Historical Trends** | 🟡 VS Code UX | Persisted historical metrics in `workspaceState` (charts). |
| **Diagnostics Report** | 🟡 Equivalent Outcome | VS Code presents issues in the "Problems View". The CLI outputs to `stdout`/`stderr`. |
| **Severity Gates & Exit Codes** | 🔵 CLI Only | Configurable `--fail-on error\|warning\|info\|hint\|none` exit codes for CI pipelines. |
| **Structured CI Exports** | 🔵 CLI Only | Export findings in `--format json`, **SARIF 2.1.0** (`--format sarif`), or **Markdown** (`--format markdown`). |

## Framework-Independent Execution Contract (`ExecutionAdapter`)

The Execution Inspector, native sidebar TreeViews, and `GherkinTestController` consume framework-independent `NormalizedExecutionEvent` streams and `ExecutionCapabilities` flags (`src/executionInspector/adapter.ts`, `src/executionInspector/core.ts`) without Behave-specific assumptions:

- **Minimal Supported Contract (`scenarioStatus: true` only):** An adapter declaring only `scenarioStatus: true` (with steps, timings, logs, source navigation, debugging, structured diffs, and outline granularity disabled) still renders accurate pass/fail counts, explicit `Limited` notices, and accurate Markdown summaries.
  Timeline displays a `Step-level timeline unsupported` banner, disables debug and navigation actions cleanly, and never fabricates `0ms` durations or leaks Behave wording.
- **Progressive Capability Degradation:** Missing step timings (`stepDurations: false`, `stepTimestamps: false`) suppress waterfall duration bars and bottleneck claims; `debugging: false` blocks debug execution at both `GherkinTestController` and webview message boundaries; and partial or truncated streams finalize all active scenarios and steps deterministically.

## Conformance Testing
The shared engine is validated automatically by `src/test/suite/conformance.test.ts`, which runs the exact same test fixtures against the VS Code Extension APIs and the compiled CLI binary, asserting that the outcomes (counts, anti-patterns detected) match perfectly.
Framework-independent execution adapter contracts (minimal capabilities, untimed steps, non-debug runners, partial event streams, and adapter failures) are validated by `src/test/suite/executionContracts.test.ts` and `src/test/suite/frameworkIndependentExecutionContracts.test.ts`.
