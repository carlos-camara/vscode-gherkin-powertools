# Gherkin Health & Analytics

Gherkin PowerTools includes a built-in **Gherkin Health Dashboard** that provides immediate insights into the architecture, quality, and maintainability of your BDD suite.

---

## What the Dashboard Does

The Analytics Dashboard analyzes your workspace in real-time leveraging the in-memory **Workspace Graph** (which connects Features, Scenarios, Steps, and Python Step Definitions) and the **BDD Anti-pattern Detection Engine**.

It generates deep heuristics and scores, including:

- **Overall Health Score**: A unified metric indicating the general state of your test suite, paired with a compact **Workspace Overview Stats** KPI strip right underneath for at-a-glance workspace totals.
- **Maintainability Score**: Penalized by technical debt such as unused step definitions, duplicated patterns, and undefined steps in feature files. Expand **View Formula** on the score card to inspect how each metric penalizes the overall score.
- **Complexity Score**: An inverse metric tracking the verbosity of your suite (e.g. overly long scenarios, massive feature files). Expand **View Formula** on the score card to see the exact breakdown of complexity penalties.
- **Technical Debt Breakdown**: Immediate access to unused steps, duplicated steps, ambiguous steps, and undefined steps flagged by the Anti-pattern Engine.
  The engine uses semantic context tracking to accurately resolve `And` and `But` steps.
  It also smartly extracts the core regex pattern, ignoring execution keywords (Given/When/Then). The structural identity model uses nested object structures to safely index complex regular expressions containing colons or unicode, ensuring that step definitions reused across different contexts are not falsely flagged as corrupted or duplicated.
- **Actionable Anti-patterns**: Prioritized rules (configurable as Error, Warning, Info, Hint, Off). The engine actively detects:
  - **Syntax Errors** that cause parse failures
  - **Oversized Features** and **Oversized Scenarios**
  - **Duplicated**, **Unused**, and **Ambiguous** Python step definitions, plus **Undefined** and **Ambiguous** `.feature` steps
  - **Excessive Tags**
  - **Inconsistent Formatting** (trailing whitespace on step lines)
- **Architecture Insights**: Rankings of the top 10 largest features and scenarios by step count, and top 10 most frequent tags (click any tag to filter related items directly).

```mermaid
flowchart LR
    Graph["WorkspaceGraph + StepAnalyzer"] --> Engine["AntiPatternEngine (500ms debounce)"]
    Engine --> Sup["SuppressionEngine (.gherkin-pt-suppressions.json)"]
    Sup --> Problems["VS Code Problems View (.feature & .py)"]
    Sup --> Dash["Gherkin Health Dashboard (Webview)"]
    Dash --> Hist["MetricsHistory (branch-isolated workspaceState)"]
```

**Interactive Filtering & Navigation**: Filter anti-patterns live by severity chips (with synchronized counts) or text search (press <kbd>/</kbd> to focus search, <kbd>Escape</kbd> or the inline `×` button to clear, or **Clear Filters** to reset all filters). Every metric, affected file, and line badge (`L20`) in the dashboard is clickable and opens the target file at the exact line in VS Code.

**Real-Time Editor Diagnostics**: Beyond the dashboard, the Anti-pattern Engine integrates directly with VS Code's problems view.
When enabled, it underlines rule violations (like Duplicated Steps or Oversized Scenarios) directly in your `.feature` and `.py` files.
To keep your editor responsive, these diagnostics are debounced by 500ms after a file change.
Note that Ambiguous Steps, Undefined Steps, and Syntax Errors are handled instantly by the real-time Linter (displaying immediate diagnostics and highly-granular Quick Fixes). They are automatically filtered out from the debounced anti-pattern engine to prevent duplicate squiggles and masking of the lightbulb action.

To prevent Quick Fixes from applying edits to stale code (e.g. if you continue typing before clicking the lightbulb), Gherkin PowerTools strictly guards its diagnostics using an internal `diagnosticRegistry` and document version validation. This isolates machine-readable diagnostic data from human-readable error messages.

**Important:** This dashboard provides *static source analysis* of your `.feature` and Python step/fixture files. For live runtime test execution results, pass rates, step timelines, and failure inspection, use the dedicated **Gherkin Execution Inspector** ([Run & Debug Guide](run_and_debug.md#gherkin-execution-inspector)).

### Multi-Framework Health & Partial Static Analysis (Behave & `pytest-bdd`)

In workspaces using **`pytest-bdd`** or mixing **Behave** and **`pytest-bdd`** roots, the Health Dashboard, Impact Analysis, and standalone CLI (`gherkin-pt analyze`/`stats`) route each project folder by its resolved framework ownership (`src/frameworks/pytestBddWorkspaceAnalytics.ts`) without importing or executing workspace Python code:
- **Zero False `undefined-steps` on `pytest-bdd`:** Bound `pytest-bdd` scenarios resolve steps strictly against visible test modules, local imports, and ancestor `conftest.py` scopes using `pytest-bdd` matcher semantics (`literal`, `parsers.parse`, `parsers.cfparse`, `parsers.re`).
- **Explicit Static Completeness (`Partial Static Analysis`):** When a `pytest-bdd` project uses dynamic bindings, custom parsers, or external `pytest_plugins`, the dashboard surfaces an accessible `Partial Static Analysis` badge and an informational `static-analysis-completeness` note (SARIF `note` in the CLI) rather than overstating certainty or fabricating false errors.
- **Scoped Fixture & Step Impact Analysis:** For `pytest-bdd` modules and `conftest.py` fixtures, Blast Radius tracing follows fixture dependency chains, `target_fixture` producers, `autouse=True` subtrees, and shadowing isolation within the owning project root.

---

## Configuration

The Anti-pattern Detection Engine's behavior can be customized in your workspace settings or `.gherkin-powertoolsrc.json`. Rules are structured into categories (Correctness, Reliability, Maintainability, Style). While Correctness rules (like syntax errors) are absolute, heuristic rules (like Oversized Scenarios) can be fine-tuned.

### Rule Severity & Threshold Configuration

You can configure rule severities and thresholds identically in your VS Code settings or `.gherkin-powertoolsrc.json` using either severity strings (`"error"`, `"warning"`, `"info"`, `"hint"`, `"off"`) or threshold objects (`maxSteps`, `maxTags`, `maxFeatureTags`, `maxScenarioTags`). These rules apply uniformly across the Editor, Health Dashboard, and standalone CLI:

```json
"gherkinPowerTools.antiPatterns.enabled": true,
"gherkinPowerTools.rules": {
    "oversized-scenario": {
        "severity": "warning",
        "maxSteps": 20
    },
    "oversized-feature": {
        "severity": "info",
        "maxSteps": 100
    },
    "excessive-tags": {
        "severity": "info",
        "maxTags": 8
    },
    "duplicated-steps": "error",
    "ambiguous-step": "error"
}
```

See the [Configuration Reference](configuration.md#unified-diagnostics-rules) for the full list of rules.

---

## Suppressing Findings

If a heuristic anti-pattern finding (such as an oversized scenario or a specific duplicated step) is deliberate or unavoidable, you can suppress it.

1. Place your cursor on the rule violation in your editor.
2. Open the Quick Fix menu (<kbd>Cmd+.</kbd> or <kbd>Ctrl+.</kbd>) and select **Suppress 'rule-id'**.
3. You will be prompted to provide a mandatory **reason** (e.g. "Approved legacy component").
4. The suppression is recorded in an external structural ledger at the root of your workspace (`.gherkin-pt-suppressions.json`).

The diagnostic is immediately removed from the editor and filtered out of the Health Dashboard. The Dashboard header displays a clickable shield badge (`🛡️ N Suppressed`) showing the number of active suppressions—click it to open `.gherkin-pt-suppressions.json` directly in VS Code. Core parse errors (e.g., `syntax-error`) cannot be suppressed.

---

## How to View the Dashboard

To generate the dashboard:
- Press <kbd>Alt+Shift+H</kbd> inside any `.feature` editor.
- Or open the Command Palette (<kbd>Ctrl+Shift+P</kbd> or <kbd>Cmd+Shift+P</kbd>), type and select **Gherkin PowerTools: Show Gherkin Health**.
- Or, right-click anywhere in a `.feature` file and select **Gherkin PowerTools > Show Gherkin Health**.

A Webview panel will open in VS Code displaying the generated HTML report. The dashboard is designed with a strict modern aesthetic, ensuring a premium, responsive, and minimalist native feel.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/dashboard.gif" alt="Gherkin Health Dashboard - showing maintainability, complexity, and tech debt metrics" width="680" />
</div>

> [!NOTE]
> The legacy "Analyze Step Definitions" command has been fully replaced by the unified Gherkin Health Dashboard.

---

## Historical Trend Analysis

To help you monitor your project's quality over time, the Gherkin Health Dashboard tracks historical trends of your main metrics.

Each time you generate the dashboard, a lightweight snapshot is recorded. The dashboard features:
- **Evolution Charts**: A line chart visualizing how your Overall Health, Maintainability, and Complexity change over time.
- **Delta Indicators**: Quick visual cues (e.g., `+5% ↑` / `-5% ↓`) showing improvements or regressions compared to the previous dashboard run.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/historical-trends.gif" alt="Historical Trends tracking technical debt over time" width="680" />
</div>

> [!IMPORTANT]
> **Privacy & Offline First:** All historical data is strictly stored locally on your machine using VS Code's `workspaceState`. The dashboard renders charts using a locally vendored copy of Chart.js under a strict nonce Content Security Policy, working 100% offline with zero external network requests.

This feature is enabled by default and retains the last 30 snapshots (configurable).

### Storage and Isolation

The metrics history is designed to be highly reliable:
- **Versioned Schema**: Data is stored using a versioned schema (`HistorySchemaV1`), ensuring that future updates will not corrupt your history.
- **Branch Isolation**: To prevent mixing metrics from different streams of work, historical snapshots are isolated per Git branch by reading `.git/HEAD` directly from the filesystem (supporting standard repos, detached HEAD, and linked Git worktrees without spawning shell subprocesses). Changing branches automatically loads the history specific to that branch.
- **Deduplication**: Equivalent consecutive snapshots are automatically deduplicated to save space.

### Managing History

You can manage your historical data using the Command Palette:
- **Export History**: Run `Gherkin PowerTools: Export History as JSON` to dump the raw snapshot data for use in your own reporting tools or CI pipelines.
- **Clear History**: Run `Gherkin PowerTools: Clear History` if you wish to reset your metrics data for the active workspace.

---

## Tag Blast Radius

In addition to the global dashboard, the extension provides inline analytics for tags via Hover.

Hover your mouse over any `@tag` or `@fixture.*` in a `.feature` file to calculate how many Scenarios and `Scenario Outline` Example rows that tag affects across your entire workspace — and inspect matching `environment.py` `@fixture` and `before_tag`/`after_tag` hooks (with docstrings and `F12` Go to Definition links).

This helps you understand the "blast radius" of executing a specific tag before you push code to CI.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/hover-tags.gif" alt="Hover on a tag - shows the number of scenarios it affects across the workspace" width="680" />
</div>

---

## Performance

- The dashboard relies on the internal `WorkspaceGraph` and `SymbolCache`, which parse all `.feature` and Python step files upon workspace load.
- Feature sizing and tag-file aggregation run in linear `O(F + S)` time over the graph generation, and overlapping refreshes use a monotonic request guard so stale or failed background calculations never overwrite newer dashboard state.
- Excluded folders (like `node_modules` or `.venv`) are appropriately ignored during the initial index to maintain performance.
- To guarantee UI responsiveness in massive workspaces, the Webview enforces strict DOM and inline-payload bounds: anti-pattern lists cap rendered groups at 30 files and 50 items per file (with interactive "Show more" expansion), tag leaderboards cap inline data to the top 200 tags, and raw `ProjectHealthMetrics` / `AntiPattern[]` blobs are not serialized into inline scripts.
- Static quality analytics remain strictly isolated from runtime test execution state (`ExecutionResultStore` and the Execution Inspector): refreshing the dashboard never mutates active runs, and runtime pass/fail outcomes never alter static health scores.
