<!-- markdownlint-disable MD033 MD041 -->

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/logo-transparent.png" alt="Gherkin PowerTools logo" width="120" />
</div>

<h1 align="center">Gherkin PowerTools: BDD, Python Behave &amp; pytest-bdd Toolkit for VS Code</h1>

<p align="center">
  <strong>AST-powered Gherkin editing, native Python Behave &amp; <code>pytest-bdd</code> Test Explorer, Execution Inspector, and offline Project Health analytics.</strong><br>
  <em>Works out of the box for <code>.feature</code> formatting and linting across 70+ dialects, with optional Python Behave and <code>pytest-bdd</code> execution, debugging, and impact analysis.</em>
</p>

<div align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools"><img src="https://img.shields.io/badge/VS%20Code%20Marketplace-Install%20Now-007ACC?style=flat-square&logo=visualstudiocode&logoColor=white" alt="Install from VS Code Marketplace" /></a>
  <a href="https://open-vsx.org/extension/carloscamara/vscode-gherkin-powertools"><img src="https://img.shields.io/badge/Open%20VSX-Install%20Now-A60EE5?style=flat-square&logo=eclipseide&logoColor=white" alt="Install from Open VSX Registry" /></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools"><img src="https://vsmarketplacebadges.dev/version-short/carloscamara.vscode-gherkin-powertools.svg?style=flat-square&color=007ACC" alt="Version" /></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fcarlos-camara%2Fvscode-gherkin-powertools%2Fbadges%2Fdownloads.json&style=flat-square" alt="Combined Downloads (VS Code Marketplace + Open VSX)" /></a>
  <a href="https://carlos-camara.github.io/vscode-gherkin-powertools/cli.html"><img src="https://img.shields.io/badge/CLI-%40carlos--camara%2Fgherkin--pt-CB3837?style=flat-square&logo=npm&logoColor=white" alt="Standalone CLI (@carlos-camara/gherkin-pt)" /></a>
  <br />
  <a href="https://github.com/carlos-camara/vscode-gherkin-powertools/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/carlos-camara/vscode-gherkin-powertools/test.yml?branch=main&style=flat-square&label=CI%20Tests&logo=githubactions&logoColor=white" alt="CI Tests" /></a>
  <a href="https://github.com/carlos-camara/vscode-gherkin-powertools/actions/workflows/github-code-scanning/codeql"><img src="https://img.shields.io/github/actions/workflow/status/carlos-camara/vscode-gherkin-powertools/github-code-scanning%2Fcodeql?branch=main&style=flat-square&label=CodeQL&logo=github&logoColor=white" alt="CodeQL" /></a>
  <a href="https://github.com/carlos-camara/vscode-gherkin-powertools/blob/main/LICENSE"><img src="https://img.shields.io/github/license/carlos-camara/vscode-gherkin-powertools?style=flat-square&color=007ACC" alt="License: MIT" /></a>
</div>

<div align="center">
  <strong><a href="https://carlos-camara.github.io/vscode-gherkin-powertools/">Read Documentation</a> • <a href="https://github.com/carlos-camara/vscode-gherkin-powertools/issues">Report Issue</a> • <a href="https://github.com/carlos-camara/vscode-gherkin-powertools">GitHub Repository</a></strong>
</div>

<br/>

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/run-demo.gif" alt="Run a Python Behave scenario from VS Code Test Explorer with live step tracking and Context Snapshot" width="680" />
</div>

<p align="center">
  <em>Run and trace Python Behave scenarios directly from the VS Code Test Explorer with live step highlights, inline duration badges, and automatic Context Snapshots.</em>
</p>

---

## ⚡ Quick Start

1. **Install** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools) or [Open VSX Registry](https://open-vsx.org/extension/carloscamara/vscode-gherkin-powertools) (for Cursor, Windsurf, VSCodium, and Antigravity).
2. **Open** any `.feature` file to activate AST formatting, live table alignment, syntax highlighting, and linting immediately (no Python required).
3. *(Optional, Python Behave or `pytest-bdd`)* Open the **Testing** sidebar to run scenarios (for `pytest-bdd`, click **Refresh** to run trusted collection first), or follow the [Getting Started](https://carlos-camara.github.io/vscode-gherkin-powertools/getting_started.html) and [Python `pytest-bdd`](https://carlos-camara.github.io/vscode-gherkin-powertools/pytest_bdd.html) guides.

---

## Why Gherkin PowerTools?

Connect plain-text `.feature` specifications directly to your Python Behave or `pytest-bdd` step definitions without leaving VS Code:

- **Native Test Explorer & Execution Inspector:** Run and trace Python Behave and `pytest-bdd` features, scenarios, and individual `Scenario Outline` rows from the VS Code sidebar (with strict isolation from ordinary pytest unit tests), then inspect timelines, parameter breakdowns, and clustered failures.
- **Workspace Intelligence:** Context-aware IntelliSense, inline Python parameter inlay hints, scoped `conftest.py` fixture navigation, and <kbd>Ctrl+Click</kbd> (<kbd>Cmd+Click</kbd> on macOS) navigation backed by bounded in-memory indexing.
- **Impact-Aware Safe Refactoring:** Rename steps across `.feature` and Python files (<kbd>F2</kbd>) with VS Code's Refactor Preview and Blast Radius CodeLens before applying changes.
- **Early Structural Validation:** Dialect-aware AST linting catches missing colons, malformed outlines, and mismatched `Examples:` columns as you edit.

### How It Compares to Legacy Gherkin Extensions

| Capability | Legacy Gherkin Extensions | Gherkin PowerTools |
| --- | --- | --- |
| **Syntax & Folding** | Basic regex highlighting; often requires a separate extension | Built-in TextMate grammar (70+ dialects, JSON/XML DocStrings) & AST semantic folding |
| **Table Formatting** | Manual format command or broken table indentation | AST formatter + live on-type table alignment as you type `\|` or `Enter` |
| **Behave & `pytest-bdd` IntelliSense** | Regex-only matching or no Python BDD support | `literal`/`parse`/`cfparse`/`re` matching, inline Python parameter inlay hints, `environment.py` hooks & `@fixture.*` autocomplete, scoped `conftest.py` fixture navigation, <kbd>F2</kbd> safe rename |
| **Test Explorer & Live Debug** | External terminal commands only | Native Test Explorer with Run & `debugpy` Debug modes for Behave and `pytest-bdd`, exact `nodeid` selection, smart `Examples:` grouping & **Gherkin Execution Inspector** |
| **Project Health Dashboard** | Not available | Offline-first interactive Dashboard (vendored Chart.js, strict nonce CSP) with Anti-Pattern Engine, multi-framework ownership & branch-isolated history |
| **CI & Code Scanning CLI** | IDE-only | Standalone `@carlos-camara/gherkin-pt` CLI with `.gherkin-powertoolsrc.json` parity, static Behave & `pytest-bdd` analysis, `--fail-on` gates, Markdown summaries & SARIF 2.1.0 |

---

## 🌟 Feature Highlights

> **[See all features in the Full Documentation →](https://carlos-camara.github.io/vscode-gherkin-powertools/)**

### 1. Missing Python Step Generation & Cross-Keyword Quick Fixes
Press <kbd>Ctrl+.</kbd> (<kbd>Cmd+.</kbd> on macOS) to generate a valid Python stub (including extracted parameter placeholders) from any undefined Gherkin step, or switch a mismatched keyword (e.g., `Then` → `Given` when already defined under `@given`) in one keypress.
- **Workspace-Aware:** Infers the destination step file from your `stepGlobs` configuration and prompts via QuickPick when multiple targets match.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/create-step.gif" alt="Generate a Python step stub from undefined Gherkin" width="680" />
</div>

### 2. Gherkin Health Dashboard & Anti-pattern Engine
Powered by the **BDD Anti-pattern Detection Engine**, visually identify unused, duplicated, ambiguous, or oversized step definitions and scenarios. Gherkin PowerTools calculates Technical Debt and Maintainability scores, persisting branch-isolated historical snapshots in an offline interactive dashboard (vendored Chart.js, strict nonce CSP).
- **Finding Suppression:** Suppress intentional anti-patterns via Quick Fixes persisted in `.gherkin-pt-suppressions.json`.
- **Batch Fix Workflow:** Run `Fix All Safe Auto-Fixable Problems` to resolve semantics-preserving diagnostics across a document.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/dashboard.gif" alt="Interactive BDD source analytics and project health dashboard" width="680" />
</div>

### 3. Real-Time Impact Analysis
A Blast Radius CodeLens appears above every Python step definition so you can check how many scenarios and outline rows depend on a step before refactoring, or spot colliding matchers (`Impact: Ambiguous`). Click the CodeLens to jump directly to affected scenarios.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/impact-analysis.gif" alt="Impact Analysis - Blast Radius CodeLens" width="680" />
</div>

### 4. Gherkin Execution Inspector (*Execution Intelligence*)
*Don't just run your tests. Understand them.* Click the dedicated **Gherkin Execution** icon in the VS Code Activity Bar to monitor live runs and recent session history alongside a shared **Gherkin Execution Inspector** editor tab:
- **Overview & Interactive Execution Map:** Live pass-rate gauge, active "Now Running" strip, in-session comparison deltas, and hover/focus metric insights (`P50`/`P95` latencies, wall-clock overhead, top bottleneck).
  Includes an adaptive **List / Grid / Features** execution map with sorting, pagination, and `@tag` filters (scaling smoothly to 1,000+ test cases), per-feature breakdown, and **Performance & Bottlenecks** charts with one-click jumps to Python step code and `.feature` scenarios.
- **Step Execution Timeline & Scenario Outline Results:** Smart default to the slowest executed scenario, `Sort` and `Slowest` quick-jump controls, aligned duration bars with `<1ms` instant markers, and slowest-step highlighting.
  Includes aligned multi-block **Scenario Outline Results** tables (preserving exact row values and partial selections) with scannable **Parameter Breakdown** pass/fail mini-cards and exact-column filtering, capped **Outline Examples** switcher (`+N more`), enriched skipped/not-executed states, and one-click source jumps.
- **Failure Inspector & Execution Output:** Automatic similar-failure clustering (`Similar | Scenarios`), contextual **Runtime Errors** / **Process Errors** filters, cleaned runner-free error callouts with direct `ParserError` file/line jumps, and highlighted `<1ms` step trails.
  Also includes workspace-prioritized collapsible stack traces with clickable source links, structured Expected vs Actual diffs when reported, an ANSI-safe output drawer, Markdown summary export, and one-click **Rerun / Rerun Failed / Debug** powered by the single native `TestController`.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-demo.gif" alt="Gherkin Execution Inspector walkthrough showing Light-theme Overview, Timeline with Scenario Outline Examples, Failures, and Dark-theme parity" width="740" />
</div>

<p align="center">
  <em>Gherkin Execution Inspector in VS Code Light and Dark themes across Overview, Timeline with Scenario Outline Parameter Breakdown, and Failure Analysis.</em>
</p>

---

## 🛠 Supported Frameworks & Capabilities

Gherkin PowerTools separates **universal Gherkin editing/analysis** from **Python Behave and `pytest-bdd` execution and navigation** so you always know what works out of the box without Python:

| Framework / Environment | Formatting, Grammar, Linting, Folding & Dashboard | Step Navigation, IntelliSense, Refactoring & Test Execution |
| --- | --- | --- |
| **Python Behave** (`behave` `1.2.6` / `1.3.3`) | ✅ Full support | ✅ Full support (Test Explorer Run, Execution Inspector, `environment.py`, `behave.ini`/`pyproject.toml`; optional `ms-python.python` or `ms-python.debugpy` required for breakpoint debugging) |
| **Python `pytest-bdd`** (`pytest` `8.3.5`/`9.2.0` + `pytest-bdd` `8.1.0`/`9.0.1`) | ✅ Full support (static binding & fixture-aware Dashboard + CLI/SARIF) | ✅ Full support (static `@scenario`/`scenarios()` binding, `conftest.py` fixture navigation, trusted `pytest --collect-only`, exact BDD `nodeid` serial Run & `debugpy` Debug, Execution Inspector with `setup`/`teardown`/`xfail`/`xpass` & Outline results) |
| **Other Gherkin Frameworks** (Cucumber, SpecFlow, Reqnroll, Playwright-BDD, etc.) | ✅ Full editor, AST formatting, linting, folding, Health Dashboard & standalone CLI | ❌ Not executed by built-in runner (editor & static analysis only; execution model is adapter-ready for future runners) |
| **No Python / Restricted Mode / Virtual Workspaces** | ✅ Full safe static editing, formatting, linting, folding & Outline | ❌ Execution, collection, debugging & code-mutating refactors safely disabled with clear guidance |

### Universal Gherkin Features (Works Without Python)
- **AST-Powered & On-Type Table Formatting:** Rapidly align tables, tags, and indentation (`Shift+Alt+F` or Editor Context Menu), auto-align Data Tables and `Examples:` live as you type `|` or `Enter` (enabled by default for `.feature` files), and automatically format embedded JSON DocStrings.
- **Native Editor Experience, TextMate Grammar & Semantic Folding:** Built-in theme-adaptive TextMate syntax highlighting (comments, strings, `<placeholders>`, numbers, tables, `@tags`, and embedded JSON/XML DocStrings), `#` line comments (<kbd>Ctrl+/</kbd>), auto-closing/surrounding pairs, smart auto-indentation, AST-backed folding across 70+ dialects, and workspace `@tag` autocomplete on `@`.
- **Structural Linting:** Catch malformed scenarios, missing/unused `Scenario Outline` `Examples:` columns (with 1-click Quick Fixes to add missing or remove unused columns), and syntax typos across 70+ spoken languages in real-time, completely ignoring invalid text inside Gherkin DocStrings (`"""`).
- **Document Outline:** Navigate complex `.feature` structures from the VS Code sidebar.
- **Gherkin Health Dashboard:** Interactive offline webview (vendored Chart.js, strict nonce CSP) to analyze oversized features, tag usage, and architectural anti-patterns with built-in DOM bounds for large workspaces.
- **Standalone CLI (`@carlos-camara/gherkin-pt`):** Enforce formatting, run the Anti-pattern Engine with `.gherkin-powertoolsrc.json` and `.gherkin-pt-suppressions.json` parity, export **SARIF 2.1.0** for GitHub Code Scanning or **Markdown** for `$GITHUB_STEP_SUMMARY`, and gate CI builds with `--fail-on`.

### Exclusive to Python Behave
- **Context-Aware IntelliSense & Parameter Inlay Hints:** Autocomplete powered by a transactional snapshot model, deterministic Step Definition Identity, recent-usage ranking, tag affinity, and clean ambiguity grouping.
  Includes `use_step_matcher("re" | "cfparse" | "parse")` & typed specifier precision, inline Python parameter inlay hints, and **AST-based Scenario Outline parameter completion & row hover previews**.
- **`environment.py` Hooks & Fixtures Intelligence:** Type `@` on a tag line to autocomplete `@fixture.*` definitions, `before_tag`/`after_tag` hook tags, and workspace `@tags` with docstrings and scenario counts; hover over any `@tag` or `@fixture.*` to inspect matching hooks/fixtures, and press <kbd>F12</kbd> to jump directly to `environment.py`.
- **Native `behave.ini` / `pyproject.toml` Auto-Discovery:** Automatically reads Behave's native configuration files (`behave.ini`, `.behaverc`, `setup.cfg`, `pyproject.toml`) to enrich step discovery with zero extra configuration.
- **Find All References:** Natively find all usages of a step across `.feature` files and jump between a Gherkin step and its Python `@step` decorator (<kbd>Shift+F12</kbd> or Context Menu).
- **Step Refactoring:** Safely extract steps or natively rename them across your entire workspace (<kbd>F2</kbd> or Context Menu), featuring progressive disclosure that triggers VS Code's Refactor Preview pane for high-impact renames.
- **Test Explorer Integration:** Run and debug features with live step tracking in both Run and Debug (`debugpy`) modes, **inline step duration badges (`✓ 14ms`, `✓ 1.85s 🐢`, `○ skipped`)**, **smart `Examples:` grouping**, **inherited native `TestTag` filtering** (`@gherkin-tests:@tag`), and pristine Markdown-formatted error traces.
  Features an automated **Focus Mode** that illuminates the active scenario in the editor and lets you re-run failed scenarios directly from their exception trace nodes.
- **BDD Anti-pattern Detection Engine:** Instant technical debt diagnostics for unused, ambiguous, or duplicated step definitions. Features Object-based Configuration to dynamically scale heuristic severities (e.g. adjust max sizes per rule).
  [View the CLI Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/cli.html) • [Capability Contract](https://carlos-camara.github.io/vscode-gherkin-powertools/capability_contract.html).
  *(Note: In Remote Development environments like WSL or SSH, run the CLI from the VS Code Integrated Terminal, not your local OS terminal).*

### Python `pytest-bdd` Support (Per-Project & Mixed Workspaces)
- **Zero-Execution Static Intelligence:** Discovers `@scenario`/`scenarios()` bindings, `bdd_features_base_dir`, `literal`/`parsers.parse`/`parsers.cfparse`/`parsers.re` step matchers, and `conftest.py` fixture visibility/shadowing without importing workspace Python code.
- **Scoped Step Generation & Refactoring:** Generates clean Python 3 step definitions without Behave `context` parameters and performs scoped <kbd>F2</kbd> renames across bound `.feature` and Python files.
- **Trusted Collection & Ordinary `pytest` Isolation:** Runs `python -m pytest --collect-only` only under Workspace Trust and executes strictly collected BDD `nodeid`s (never running ordinary non-BDD pytest tests and never mutating `pyproject.toml`/`pytest.ini`).
- **Execution Inspector, Outlines & Reports:** Tracks `setup`/`teardown`/`scenario_body` vs `step` failures, `xfail`/`xpass`, multi-block `Scenario Outline` rows with duplicate values and custom parameter IDs, and exports redacted Markdown, JSON, and CSV reports.
- **Multi-Root & Mixed Workspaces:** Behave and `pytest-bdd` projects run side-by-side in the same workspace with independent `gherkinPowerTools.framework`, interpreter, and argument isolation. See the [Python `pytest-bdd` Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/pytest_bdd.html) and [Compatibility Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/compatibility.html).

---

## ⚙️ Essential Configuration

Share team formatting and diagnostic rules by committing a `.gherkin-powertoolsrc.json` to your project root.

| Setting | Default | Description |
| --- | --- | --- |
| `gherkinPowerTools.profile` | `"custom"` | Formatting baseline: `strict`, `team`, `minimal`, `legacy`, or `custom`. |
| `gherkinPowerTools.framework` | `"auto"` | Per-folder framework routing: `"auto"`, `"behave"`, or `"pytest-bdd"`. |
| `gherkinPowerTools.featureRoots` | `[]` | Optional workspace-relative `.feature` directories (empty preserves default `**/*.feature` discovery). |
| `gherkinPowerTools.rules` | `{...}` | Diagnostic rule severity overrides (e.g., `"error"`, `"warning"`, `"info"`, `"hint"`, or `"off"`). |
| `gherkinPowerTools.behave.stepGlobs` | `["**/steps/**/*.py", ...]` | Paths to Python Behave step definitions. |
| `gherkinPowerTools.behave.execution` | `{"executable": "behave", "arguments": []}` | Secure Test Explorer execution command (e.g., `{"executable": "poetry", "arguments": ["run", "behave"]}`). |
| `gherkinPowerTools.behave.localExecutable` | *None* | Machine-specific override for the Behave executable absolute path. |
| `gherkinPowerTools.pytest.pythonInterpreter` | *None* | Optional Python interpreter override for `pytest-bdd` collection, execution, and debugging (restricted in Restricted Mode). |
| `gherkinPowerTools.pytest.additionalArguments` | `[]` | Optional extra `pytest` flags (such as `-k` or `-m`) for `pytest-bdd` projects (restricted in Restricted Mode). |
| `gherkinPowerTools.execution.showStepDurations` | `true` | Show inline execution duration badges (`✓ 14ms`, `✓ 1.85s 🐢`) at the end of executed steps. |
| `gherkinPowerTools.execution.slowStepThresholdMs` | `1000` | Duration threshold in milliseconds before a step badge is marked slow (`🐢`). |
| `gherkinPowerTools.execution.autoOpenInspector` | `false` | Automatically open the Gherkin Execution Inspector tab when a test run starts. |
| `gherkinPowerTools.inlayHints.enabled` | `true` | Display inline Python parameter name inlay hints next to matched step arguments. |
| `[feature] editor.formatOnType` | `true` | Enabled out of the box via language-scoped defaults for live `\|` / `Enter` table alignment. |

*Visit the **[Configuration Reference](https://carlos-camara.github.io/vscode-gherkin-powertools/configuration.html)** for all available settings.*

---

## ⚠️ Known Limitations & Troubleshooting

- **VS Code & Host Requirements:** Requires VS Code `1.93.0+` (validated against both `1.93.0` and current stable).
  Virtual workspaces (such as `github.dev`) support editing, formatting, linting, and static navigation, while Behave and `pytest-bdd` collection, execution, and debugging require Desktop, WSL, SSH, Dev Containers, or Codespaces ([Compatibility Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/compatibility.html)).
- **Verified Python BDD Versions & Serial `pytest-bdd` Mode:** Validated against pinned Python `3.10` (`behave==1.2.6`, `pytest==8.3.5` + `pytest-bdd==8.1.0`) and Python `3.13` (`behave==1.3.3`, `pytest==9.2.0` + `pytest-bdd==9.0.1`) pairs; Gherkin PowerTools never auto-installs packages. `pytest-bdd` runs require serial mode — active `pytest-xdist` (`-n`, `--dist`, `--forked`) or retry/repeat flags (`--reruns`, `--count`) in `addopts` or settings are explicitly rejected with actionable guidance rather than silently altering project config.
- **Execution History & Formatter/Reporter Scope:** Execution Inspector retains active runs plus the latest 5 completed runs in memory for the current session (bounded logs are never written to disk). Default Behave execution does not emit lifecycle hook durations (`before_scenario`, `after_step`) or step-scoped stdout capture; unavailable metrics are explicitly omitted rather than fabricated, and `pytest-bdd` never captures fixture `repr` or environment dumps.
- **Debugging Requires Optional Python Extension:** Interactive breakpoint debugging requires the official Microsoft Python extension (`ms-python.python`) or Python Debugger (`ms-python.debugpy`) in a trusted Desktop or Remote workspace folder; when absent, editing, linting, and Test Explorer **Run** continue working normally.
- **Quick Troubleshooting:**
  - **Missing Python, `behave`, or `pytest-bdd`:** Static editing, formatting, linting, and the Health Dashboard still work without Python. To run tests, install `behave` or a pinned `pytest` + `pytest-bdd` pair in your project environment and run **Gherkin PowerTools: Diagnose Workspace** (`Alt+Shift+D`).
  - **Indexing or Degraded Startup:** Run **Gherkin PowerTools: Show Indexing Status** to inspect background service readiness and retry failed services cleanly.
  - **Partial Scenario Outline Runs:** Running a single `Examples:` row or a tag-filtered subset preserves executed rows with measured durations and marks unreached rows as **Not Executed** (`◦`) distinct from **Skipped** (`–`).
  - See the full **[Troubleshooting Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/troubleshooting.html)**, **[Python `pytest-bdd` Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/pytest_bdd.html)**, and **[Run & Debug Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/run_and_debug.html)**.

---
## Support & Contributions

- 📖 **[Read the Full Documentation](https://carlos-camara.github.io/vscode-gherkin-powertools/)**
- 💬 **[Join GitHub Discussions](https://github.com/carlos-camara/vscode-gherkin-powertools/discussions)**
- 🐛 **[Report an Issue](https://github.com/carlos-camara/vscode-gherkin-powertools/issues)**

Contributions are welcome! Please read the [Contributing Guide](https://github.com/carlos-camara/vscode-gherkin-powertools/blob/main/CONTRIBUTING.md).

---
<div align="center">
  <br>
  <strong>Enjoying Gherkin PowerTools?</strong> <a href="https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools&ssr=false#review-details">Leave a rating on the Marketplace!</a> ⭐⭐⭐⭐⭐
</div>
