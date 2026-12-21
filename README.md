<!-- markdownlint-disable MD033 MD041 -->

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/logo-transparent.png" alt="Gherkin PowerTools logo" width="120" />
</div>

<h1 align="center">Gherkin PowerTools: Workspace Intelligence for Python Behave</h1>

<p align="center">
  <strong>Visual execution, AST-powered linting, and real-time impact analysis for enterprise BDD teams.</strong><br>
  <em>A premium VS Code testing environment that transforms plain-text Gherkin specifications into an interactive, debuggable, and strictly validated codebase.</em>
</p>

<div align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools"><img src="https://img.shields.io/badge/VS%20Code%20Marketplace-Install%20Now-007ACC?style=flat-square&logo=visualstudiocode&logoColor=white" alt="Install from Marketplace" /></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools"><img src="https://vsmarketplacebadges.dev/version-short/carloscamara.vscode-gherkin-powertools.svg?style=flat-square&color=007ACC" alt="Version" /></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools"><img src="https://vsmarketplacebadges.dev/downloads-short/carloscamara.vscode-gherkin-powertools.svg?style=flat-square&color=007ACC" alt="Downloads" /></a>
  <a href="https://carlos-camara.github.io/vscode-gherkin-powertools/cli.html"><img src="https://img.shields.io/badge/CLI-%40carlos--camara%2Fgherkin--pt-CB3837?style=flat-square&logo=npm&logoColor=white" alt="Standalone CLI (@carlos-camara/gherkin-pt)" /></a>
  <br />
  <a href="https://github.com/carlos-camara/vscode-gherkin-powertools/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/carlos-camara/vscode-gherkin-powertools/test.yml?branch=main&style=flat-square&label=CI%20Tests&logo=githubactions&logoColor=white" alt="CI Tests" /></a>
  <a href="https://github.com/carlos-camara/vscode-gherkin-powertools/actions/workflows/github-code-scanning/codeql"><img src="https://img.shields.io/github/actions/workflow/status/carlos-camara/vscode-gherkin-powertools/github-code-scanning%2Fcodeql?branch=main&style=flat-square&label=CodeQL&logo=github&logoColor=white" alt="CodeQL" /></a>
  <a href="https://github.com/carlos-camara/vscode-gherkin-powertools/blob/main/LICENSE"><img src="https://img.shields.io/github/license/carlos-camara/vscode-gherkin-powertools?style=flat-square&color=007ACC" alt="License: MIT" /></a>
</div>

<div align="center">
  <strong><a href="https://carlos-camara.github.io/vscode-gherkin-powertools/">Read Documentation</a> â€¢ <a href="https://github.com/carlos-camara/vscode-gherkin-powertools/issues">Report Issue</a> â€¢ <a href="https://github.com/carlos-camara/vscode-gherkin-powertools">GitHub Repository</a></strong>
</div>

<br/>

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/debug-demo.gif" alt="Run and Debug a Behave scenario from Test Explorer" width="680" />
</div>

<p align="center">
  <em>Visually run, debug, and track your Python Behave scenarios directly from the VS Code Test Explorer.</em>
</p>

---

## âš¡ Quick Start

1. **Install** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools).
2. **Open** any `.feature` file to rapidly activate formatting and linting.
3. *(Behave only)* Gherkin PowerTools automatically discovers your project and offers a guided Walkthrough.

---

## Why Gherkin PowerTools?

A premium testing environment that eliminates the friction between plain-text `.feature` files and your Python backend logic:

- **Visual Testing Integration:** Run, debug, and trace Python Behave scenarios visually directly from the VS Code sidebar.
- **Workspace Intelligence:** Context-aware IntelliSense and <kbd>Ctrl+Click</kbd> (<kbd>Cmd+Click</kbd> on macOS) navigation with fast in-memory indexing.
- **Impact-Aware Safe Refactoring:** Natively rename steps across your entire workspace (<kbd>F2</kbd>) and receive automatic alerts when the blast radius is large before committing the change.
- **Catch Errors Before CI:** Dialect-aware real-time AST linting catches malformed syntax as you type.

### How It Compares to Legacy Gherkin Extensions

| Capability | Legacy Gherkin Extensions | Gherkin PowerTools |
| --- | --- | --- |
| **Syntax & Folding** | Basic regex highlighting; often requires a separate extension | Built-in TextMate grammar (70+ dialects, JSON/XML DocStrings) & AST semantic folding |
| **Table Formatting** | Manual format command or broken table indentation | AST formatter + live on-type table alignment as you type `\|` or `Enter` |
| **Behave IntelliSense & Inlay Hints** | Regex-only matching or no Python Behave support | `parse`/`cfparse`/`re` matching, inline Python parameter inlay hints, `environment.py` hooks & `@fixture.*` autocomplete, <kbd>F2</kbd> safe rename |
| **Test Explorer & Live Debug** | External terminal commands only | Native Test Explorer with live step tracking in Run & `debugpy` Debug modes, inline duration badges, smart `Examples:` grouping & **Gherkin Execution Inspector** |
| **Project Health Dashboard** | Not available | Offline-first interactive Dashboard (vendored Chart.js, strict nonce CSP) with Anti-Pattern Engine & branch-isolated history |
| **CI & Code Scanning CLI** | IDE-only | Standalone `@carlos-camara/gherkin-pt` CLI with `.gherkin-powertoolsrc.json` parity, `--fail-on` gates, Markdown summaries & SARIF 2.1.0 |

---

## ðŸŒŸ Feature Highlights

> **[See all features in the Full Documentation â†’](https://carlos-camara.github.io/vscode-gherkin-powertools/)**

### 1. Missing Python Step Generation & Cross-Keyword Quick Fixes
Press <kbd>Ctrl+.</kbd> (<kbd>Cmd+.</kbd> on macOS) to instantly generate a valid Python stubâ€”complete with extracted regex parametersâ€”from any undefined Gherkin step, or switch a mismatched keyword (e.g., `Then` â†’ `Given` when already defined under `@given`) in one keypress.
- **Workspace-Aware:** Intelligently infers the optimal destination based on your `stepGlobs` configuration, resolving ambiguity safely via QuickPick.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/create-step.gif" alt="Generate a Python step stub from undefined Gherkin" width="680" />
</div>

### 2. Gherkin Health Dashboard & Anti-pattern Engine
Powered by the new **BDD Anti-pattern Detection Engine**, you can now visually identify unused, duplicated, ambiguous, or highly complex step definitions and scenarios. Gherkin PowerTools calculates Technical Debt and Maintainability, persisting branch-isolated historical snapshots to securely visualize your project's evolution over time in a premium, interactive dashboard.
- **Finding Suppression:** Safely suppress deliberate anti-patterns using Quick Fixes, with all suppressions persisted to a centralized ledger (`.gherkin-pt-suppressions.json`).
- **Batch Fix Workflow:** Run the `Fix All Safe Auto-Fixable Problems` command to automatically correct semantics-preserving errors across a whole document.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/dashboard.gif" alt="Interactive BDD source analytics and project health dashboard" width="680" />
</div>

### 3. Real-Time Impact Analysis
A Blast Radius CodeLens appears above every Python step definition. View exactly how many scenarios will be impacted before refactoring, or instantly see if a step is involved in multiple colliding matchers (`Impact: Ambiguous`). Click the CodeLens to jump directly to the affected scenarios.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/impact-analysis.gif" alt="Impact Analysis - Blast Radius CodeLens" width="680" />
</div>

### 4. Gherkin Execution Inspector (*Execution Intelligence*)
*Don't just run your tests. Understand them.* Click the dedicated **Gherkin Execution** icon in the VS Code Activity Bar to monitor live runs and recent session history alongside a shared **Gherkin Execution Inspector** editor tab:
- **Overview & Interactive Execution Map:** Live pass-rate gauge, active "Now Running" strip, in-session comparison deltas, and hover/focus metric insights (`P50`/`P95` latencies, wall-clock overhead, top bottleneck).
  Includes an adaptive **List / Grid / Features** execution map with sorting, pagination, and `@tag` filters (scaling smoothly to 1,000+ test cases), per-feature breakdown, and **Performance & Bottlenecks** charts with one-click jumps to Python step code and `.feature` scenarios.
- **Step Execution Timeline & Scenario Outline Results:** Smart default to the slowest executed scenario, `Sort` and `Slowest` quick-jump controls, horizontal duration bars with `<1ms` instant markers, and slowest-step highlighting.
  Includes paginated multi-block **Scenario Outline Results** tables (preserving exact row values and partial selections) with non-causal **Parameter Breakdown** counts, capped **Outline Examples** switcher (`+N more`), enriched skipped/not-executed states, and one-click source jumps.
- **Failure Inspector & Execution Output:** Automatic root-cause failure clustering (`By Cause | Scenarios`), cleaned runner-free error callouts with direct `ParserError` file/line jumps, and highlighted step trails.
  Also includes collapsible stack traces with clickable source links, structured Expected vs Actual diffs when reported, an ANSI-safe output drawer, Markdown summary export, and one-click **Rerun / Rerun Failed / Debug** powered by the single native `TestController`.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-demo.gif" alt="Gherkin Execution Inspector walkthrough showing Light-theme Overview, Timeline with Scenario Outline Examples, Failures, and Dark-theme parity" width="740" />
</div>

<p align="center">
  <em>Gherkin Execution Inspector in VS Code Light and Dark themes across Overview, Timeline with Scenario Outline Parameter Breakdown, and Failure Analysis.</em>
</p>

---

## ðŸ›  Supported Frameworks & Capabilities

Gherkin PowerTools separates **universal Gherkin editing/analysis** from **Python Behave execution and navigation** so you always know what works out of the box without Python:

| Framework / Environment | Formatting, Grammar, Linting, Folding & Dashboard | Step Navigation, IntelliSense, Refactoring & Test Execution |
| --- | --- | --- |
| **Python Behave** (`behave`) | âœ… Full support | âœ… Full support (Test Explorer Run/Debug, Execution Inspector, `environment.py`, `behave.ini`/`pyproject.toml`) |
| **Other Gherkin Frameworks** (Cucumber, SpecFlow, Reqnroll, Playwright-BDD, etc.) | âœ… Full editor, AST formatting, linting, folding, Health Dashboard & standalone CLI | âŒ Not executed by built-in runner (editor & static analysis only; execution model is adapter-ready for future runners) |
| **No Python / Restricted Mode** | âœ… Full safe static editing, formatting, linting, folding & Outline | âŒ Execution, debugging & code-mutating refactors blocked safely with clear guidance |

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
- **Test Explorer Integration:** Run and debug features with live step tracking in both Run and Debug (`debugpy`) modes, **inline step duration badges (`âœ“ 14ms`, `âœ“ 1.85s ðŸ¢`, `â—‹ skipped`)**, **smart `Examples:` grouping**, **inherited native `TestTag` filtering** (`@gherkin-tests:@tag`), and pristine Markdown-formatted error traces.
  Features an automated **Focus Mode** that illuminates the active scenario in the editor and lets you re-run failed scenarios directly from their exception trace nodes.
- **BDD Anti-pattern Detection Engine:** Instant technical debt diagnostics for unused, ambiguous, or duplicated step definitions. Features Object-based Configuration to dynamically scale heuristic severities (e.g. adjust max sizes per rule).
  [View the CLI Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/cli.html) â€¢ [Capability Contract](https://carlos-camara.github.io/vscode-gherkin-powertools/capability_contract.html).
  *(Note: In Remote Development environments like WSL or SSH, run the CLI from the VS Code Integrated Terminal, not your local OS terminal).*

---

## âš™ï¸ Essential Configuration

Share team formatting and diagnostic rules by committing a `.gherkin-powertoolsrc.json` to your project root.

| Setting | Default | Description |
| --- | --- | --- |
| `gherkinPowerTools.profile` | `"custom"` | Formatting baseline: `strict`, `team`, `minimal`, `legacy`, or `custom`. |
| `gherkinPowerTools.rules` | `{...}` | Diagnostic rule severity overrides (e.g., `"error"`, `"warning"`, `"info"`, `"hint"`, or `"off"`). |
| `gherkinPowerTools.behave.stepGlobs` | `["**/steps/**/*.py", ...]` | Paths to Python step definitions. |
| `gherkinPowerTools.behave.execution` | `{"executable": "behave", "arguments": []}` | Secure Test Explorer execution command (e.g., `{"executable": "poetry", "arguments": ["run", "behave"]}`). |
| `gherkinPowerTools.behave.localExecutable` | *None* | Machine-specific override for the Behave executable absolute path. |
| `gherkinPowerTools.execution.showStepDurations` | `true` | Show inline execution duration badges (`âœ“ 14ms`, `âœ“ 1.85s ðŸ¢`) at the end of executed steps. |
| `gherkinPowerTools.execution.slowStepThresholdMs` | `1000` | Duration threshold in milliseconds before a step badge is marked slow (`ðŸ¢`). |
| `gherkinPowerTools.execution.autoOpenInspector` | `false` | Automatically open the Gherkin Execution Inspector tab when a test run starts. |
| `gherkinPowerTools.inlayHints.enabled` | `true` | Display inline Python parameter name inlay hints next to matched step arguments. |
| `[feature] editor.formatOnType` | `true` | Enabled out of the box via language-scoped defaults for live `\|` / `Enter` table alignment. |

*Visit the **[Configuration Reference](https://carlos-camara.github.io/vscode-gherkin-powertools/configuration.html)** for all available settings.*

---

## âš ï¸ Known Limitations & Troubleshooting

- **VS Code & Host Requirements:** Requires VS Code `1.93.0+` (validated against both `1.93.0` and current stable).
  Virtual workspaces (such as `github.dev`) support editing, formatting, linting, and static navigation, while Behave test execution and debugging require Desktop, WSL, SSH, Dev Containers, or Codespaces ([Compatibility Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/compatibility.html)).
- **Execution History & Behave Formatter Scope:** Execution Inspector retains active runs plus the latest 5 completed runs in memory for the current session (bounded logs are never written to disk). Default Behave execution does not emit lifecycle hook durations (`before_scenario`, `after_step`) or step-scoped stdout capture; unavailable metrics are explicitly omitted rather than fabricated.
- **Debugging Requires Python Extension:** Interactive breakpoint debugging requires the official Microsoft Python extension (`ms-python.python`) in a trusted workspace folder.
- **Quick Troubleshooting:**
  - **Missing Python or `behave`:** Static editing, formatting, linting, and the Health Dashboard still work without Python. To run tests, install `behave` in your project environment or set `gherkinPowerTools.behave.execution` / `gherkinPowerTools.behave.localExecutable`, then run **Gherkin PowerTools: Diagnose Workspace** (`Alt+Shift+D`).
  - **Indexing or Degraded Startup:** Run **Gherkin PowerTools: Show Indexing Status** to inspect background service readiness and retry failed services cleanly.
  - **Partial Scenario Outline Runs:** Running a single `Examples:` row or a tag-filtered subset preserves executed rows with measured durations and marks unreached rows as **Not Executed** (`â—¦`) distinct from **Skipped** (`â€“`).
  - See the full **[Troubleshooting Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/troubleshooting.html)** and **[Run & Debug Guide](https://carlos-camara.github.io/vscode-gherkin-powertools/run_and_debug.html)**.

---
## Support & Contributions

- ðŸ“– **[Read the Full Documentation](https://carlos-camara.github.io/vscode-gherkin-powertools/)**
- ðŸ’¬ **[Join GitHub Discussions](https://github.com/carlos-camara/vscode-gherkin-powertools/discussions)**
- ðŸ› **[Report an Issue](https://github.com/carlos-camara/vscode-gherkin-powertools/issues)**

Contributions are welcome! Please read the [Contributing Guide](https://github.com/carlos-camara/vscode-gherkin-powertools/blob/main/CONTRIBUTING.md).

---
<div align="center">
  <br>
  <strong>Enjoying Gherkin PowerTools?</strong> <a href="https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools&ssr=false#review-details">Leave a rating on the Marketplace!</a> â­â­â­â­â­
</div>
