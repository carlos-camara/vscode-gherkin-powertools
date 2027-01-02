# Run and Debug (Test Explorer)

Gherkin PowerTools integrates directly with the native VS Code **Testing** sidebar to let you run and debug both **Python Behave** and **`pytest-bdd`** scenarios without leaving the editor.

> For `pytest-bdd` installation, `@scenario`/`scenarios()` bindings, fixture scope, and serial-execution requirements, see the dedicated [Python `pytest-bdd` Guide](pytest_bdd.md).

---

## Test Discovery

Open the Testing sidebar by clicking the flask icon in the Activity Bar, or run **View: Show Testing** from the Command Palette (<kbd>Ctrl+Shift+P</kbd> / <kbd>Cmd+Shift+P</kbd>).

The Test Explorer populates a live tree of your workspace:
- **Feature Nodes**
- **Rule Nodes**
- **Scenario Nodes**
- **Examples Group Nodes** (Shown automatically when a `Scenario Outline` defines multiple or named `Examples:` tables, so each dataset is visually separated and runnable on its own)
- **Scenario Outline Example Rows** (Allows you to run a single row of data from a table!)

The tree updates automatically as you type in your `.feature` files (debounced by 400ms). You do not need to save the file to see new tests appear. Thanks to native chronological sorting (`sortText`), scenarios are ordered exactly as they appear in your `.feature` files from top to bottom, rather than alphabetically.

### Inherited Test Explorer Tags
Feature-level, Rule-level, Scenario-level, and `Examples:`-level Gherkin tags are automatically inherited down to every Scenario and Example row `TestItem` using VS Code's native `TestTag` API.
Because VS Code namespaces custom `TestTag` filters by controller ID, type `@` (or click the funnel icon) in the Test Explorer search bar to autocomplete filters such as `@gherkin-tests:@smoke`, `@gherkin-tests:@regression`, or `-@gherkin-tests:@wip`.

---

## Running Scenarios

You can run your tests at any level of granularity:

- **Run Workspace:** Click the Play button at the top of the Testing view to run all feature files.
- **Run Feature:** Click the Play button next to a specific `.feature` file.
- **Run Scenario:** Click the Play button next to a single Scenario.
- **Run Example Row:** Click the Play button next to a single row inside a Scenario Outline.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/run-demo.gif" alt="Run a Behave scenario from Test Explorer" width="680" />
</div>

### Running Individual Example Rows

Version 1.7.8 introduced the ability to run or debug specific data rows within a `Scenario Outline`. You will see "Run" and "Debug" icons directly in the editor's gutter for each row under the `Examples:` table. This allows you to isolate and test specific datasets without running the entire matrix.

- **Exact Selection & Exclusions:** Test Explorer filters and exclusions (`request.exclude`) run only the non-excluded scenarios or example rows, never silently broadening to a parent feature or outline.
- **Single-Target Debugging:** Debugging supports a single feature, scenario, or example row at a time; multi-select or grouped `Examples:` table debug requests explain why they are unavailable rather than expanding to the full outline.
- **Deleted & Stale Targets:** Reruns from Test Explorer, editor commands, or Execution Inspector history re-validate source files on disk and explain cleanly if a file was deleted or a scenario line moved instead of running the wrong scope.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/examples-run.gif" alt="Run a specific example row inside a Scenario Outline" width="680" />
</div>

### Console Output & Failure Reporting
When you execute a test, the VS Code **Test Results** panel will display Behave's live standard output and standard error.
When targeting a single Scenario or Example row, Gherkin PowerTools automatically passes `--no-skipped` to Behave so unrelated scenarios in the same file do not clutter the output (unless `--show-skipped` or `-k` is explicitly set in `gherkinPowerTools.behave.additionalArguments`).

If a test fails, the node in the tree will turn red. To keep your editor clean, error messages and stack traces are **collapsed by default**.
You can view the exact failure details by explicitly clicking on the failed step or the error message within the Test Explorer.
Exception stack traces are fully formatted as **Markdown code blocks** for pristine readability inside the Test Peek view.
You can also quickly re-run only the failed scenario directly by clicking the "Run" icon next to the exception node (e.g., `Failed at line X`) in the Test Explorer.

### Live Step Tracking (Execution Animation)
As Behave executes or debugs your scenarios in the background, Gherkin PowerTools receives real-time `step_start` events.
The extension uses VS Code's decoration API to visually highlight the exact step currently executing (or paused on a breakpoint) in the `.feature` file without stealing editor focus from your Python step definitions. You can watch your scenario "run" line by line right inside the editor!

```mermaid
sequenceDiagram
    participant UI as Test Explorer
    participant Ext as GherkinTestController
    participant Behave as Python Behave + vscode_behave_formatter.py
    participant Editor as Active .feature Editor

    alt Run Mode (cp.spawn with shell=false)
        UI->>Ext: Run Feature / Scenario / Example Row
        Ext->>Behave: Spawn Behave with custom formatter
        Behave-->>Ext: stdout ##VSCODE_BEHAVE_EVENT: (scenario / step_start / step / scenario_result)
        Ext->>Editor: Highlight active step + inline duration badge
    else Debug Mode (debugpy)
        UI->>Ext: Debug Feature / Scenario
        Ext->>Behave: Launch debugpy + VSCODE_BEHAVE_EVENTS_FILE (0o600 NDJSON)
        Behave-->>Ext: Append NDJSON events (keeps Debug Console clean)
        Ext->>Editor: Update active step highlight without stealing Python focus
    end
    Behave-->>Ext: scenario_result (Final Context Snapshot + pass/fail status in Run mode)
    Ext->>UI: Update Test Explorer status and Test Results output
```

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/live-tracking.gif" alt="Live Step Tracking animating the execution of a Gherkin scenario" width="680" />
</div>

### Inline Step Duration Badges (Live Performance Lens)
As each step completes during a Test Explorer **Run**, Gherkin PowerTools displays a subtle inline duration badge at the end of the executed step line in your `.feature` editor:
- Passed step: `✓ 14ms`
- Slow step (exceeding `gherkinPowerTools.execution.slowStepThresholdMs`, default `1000` ms): `✓ 1.85s 🐢`
- Failed step: `✗ 310ms`
- Skipped step: `– skipped`

Badges automatically clear when you start a new run or edit the `.feature` file, and can be toggled with `gherkinPowerTools.execution.showStepDurations`.

### Final Context State (Context Snapshot)
When a scenario finishes executing, Gherkin PowerTools automatically inspects the Behave `context` object and extracts all variables that were dynamically set during the run. This snapshot is formatted and injected directly into the **Test Results** output, allowing you to easily verify your test data state without needing to attach a debugger.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/context-snapshot.gif" alt="Context Snapshot showing Behave variables in the Test Output" width="680" />
</div>

**Navigation & Focus Mode:** Clicking on any Feature, Scenario, or Example row in the Test Explorer will intuitively navigate you directly to its definition in the `.feature` file. The **Focus Mode** automatically illuminates the selected block with a strong accent border, making it instantly distinguishable even in massive files.

### Cancellation & Safety Timeouts
You can safely cancel a frozen or long-running execution by clicking the Stop button (Square icon) in the Test Explorer. The extension issues a forceful `SIGKILL` command to guarantee the underlying Python process terminates immediately. Built-in safety timeouts also protect against stuck runs (`5` minutes for Run mode, `10` minutes fallback cleanup for Debug mode).

---

## Debugging

Gherkin PowerTools makes attaching the Python debugger to Behave trivial.

*Note: You must have the official [Python extension](https://marketplace.visualstudio.com/items?itemName=ms-python.python) or [Python Debugger (`ms-python.debugpy`)](https://marketplace.visualstudio.com/items?itemName=ms-python.debugpy) installed to use the debugger.*

### How to Debug

1. Open your Python step definition file.
2. Click in the left margin to place a red **Breakpoint** inside the step you want to debug.
3. Open the Test Explorer.
4. Click the **Debug (Bug icon)** next to the Scenario or Feature you want to run.

The extension will launch Behave attached to `debugpy`. Execution will halt at your breakpoint, allowing you to inspect variables, step into functions, and evaluate expressions in the Debug Console.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/debug-demo.gif" alt="Debug a Behave scenario" width="680" />
</div>

### Debug vs Run Profiles
- The **Run** profile creates a test run, updates pass/fail badges in the UI, renders inline step duration badges, and prints Final Context Snapshots.
- The **Debug** profile launches an isolated `debugpy` session with live active-step highlighting in `.feature` files. It intentionally does **not** overwrite your previous test history (green checkmarks remain intact).

---

## Customizing the Execution Environment

By default, the extension uses **Zero-Config Environment Discovery**. It securely communicates with the official Microsoft Python extension to detect your active virtual environment.
If the Microsoft Python extension defaults to a global interpreter, Gherkin PowerTools will automatically search your workspace for local virtual environments (e.g. `.venv`, `venv`, `env`) and prioritize them without any manual configuration.

If you need to override the execution engine entirely (e.g. wrapping Behave inside a docker command or a custom runner script), you can configure the base executable securely using the structured `behave.execution` object in your portable `.gherkin-powertoolsrc.json` or `.vscode/settings.json`:

```json
"gherkinPowerTools.behave.execution": {
    "executable": "docker-compose",
    "arguments": ["run", "--rm", "test-runner", "behave"]
}
```

### Machine-Specific Overrides
If you need to use an absolute path (e.g. to a local Python interpreter or a `.venv/bin/behave` executable), you should **not** commit this to your shared settings. Instead, use the machine-overridable setting in your global User Settings:

```json
"gherkinPowerTools.behave.localExecutable": "/home/user/.venv/bin/behave"
```
This strictly overrides the `executable` specified in `behave.execution`, keeping your project configuration portable and secure.

You can also pass persistent arguments (like passing userdata to the environment):

```json
"gherkinPowerTools.behave.additionalArguments": [
    "-D", "env=staging",
    "--no-capture"
]
```

### Edit Test Arguments
If you need to adjust Behave or `pytest-bdd` runner arguments on the fly (for example `--tags=@wip` for Behave or `-m smoke -v` for `pytest-bdd`), use the **Edit Test Arguments…** button in the Test Explorer toolbar (or **Edit Feature Test Arguments…** / **Edit Scenario Test Arguments…** from the Command Palette or Command Center).
In a multi-root workspace with no unambiguous active editor, you are prompted to choose the target workspace folder first so arguments are never applied to the wrong project.
You can choose **Just for this session** (scoped strictly in memory to the selected workspace folder and framework, snapshotted at launch, and cleared automatically if the folder is removed).
You can also choose **Save to Workspace** (persists non-sensitive arguments to `gherkinPowerTools.behave.additionalArguments` or `gherkinPowerTools.pytest.additionalArguments` and clears that folder's session override) or **Reset to Workspace Settings** when an override is active.
Editing arguments never starts a test run automatically, and arguments containing secret-like values (such as `api_key=...`, `token=...`, or `password=...`) are kept in volatile session memory only and are never written to Workspace Settings.

### Process Execution & Argument Security
- **Direct Executable + Argv (No Shell):** Test Explorer runs (`child_process.spawn` with `shell: false`), VS Code Task runs (`vscode.ProcessExecution`), and debug launches (`debugpy` `args` array) always pass executable and argument vectors directly without shell concatenation.
  Spaces, quotes, shell metacharacters, and Unicode in file paths, tags, or `-D` definitions arrive unchanged at Behave without shell interpretation.
- **Executable & Argv Policy:** Bare `PATH` executable names containing spaces or shell metacharacters, control characters, NUL bytes in arguments, and Windows `.bat`/`.cmd` wrapper scripts (blocked under `shell: false`) are rejected with actionable errors before spawning any process.
- **Command Log & Terminal Redaction:** Debug logs, spawn error diagnostics, and `DiagnosticEngine` reports redact secret flags (`--token`, `--password`, `--api-key`, etc.), `-D key=secret` values, `Bearer`/`Basic` tokens, and credentials embedded in URLs.
  When VS Code Task runs include sensitive arguments, terminal command echo (`presentationOptions.echo`) is automatically disabled so secrets are not printed to the Tasks terminal.

---

## Remote & Virtual Workspaces (WSL, SSH, Dev Containers, Codespaces)

Gherkin PowerTools declares `"extensionKind": ["workspace"]` so VS Code runs the extension inside your
WSL distro, Remote-SSH server, Dev Container, or GitHub Codespace.
Behave and `pytest-bdd` processes, Python interpreter lookup, and filesystem reads execute in the remote host
context, and `vscode-remote://` URIs (including spaces and authority names) are preserved across execution
events, stack-trace links, and Test Explorer navigation.

- **Remote interpreter paths:** Always configure `gherkinPowerTools.behave.localExecutable`,
  `gherkinPowerTools.pytest.pythonInterpreter`, or `python.defaultInterpreterPath` using paths valid inside
  the remote host (never a local Windows drive path such as `C:\...` on a Linux remote host; the extension
  rejects cross-OS path mismatches with an actionable error instead of silently falling back).
- **Virtual workspaces (`vscode-vfs://`) & VS Code for the Web (`vscode.dev` / `github.dev`):**
  Behave and `pytest-bdd` collection, execution, and debugging require a local or remote OS Extension Host
  and are blocked cleanly with an explanatory message on virtual workspaces. See
  [Compatibility](compatibility.md) for the full matrix.

---

### `pytest-bdd` Collection, Exact Execution & Serial Mode

For workspace folders owned by `pytest-bdd`:
- **Trusted Collection (`Refresh`):** Click **Refresh** in the Testing sidebar to run `python -m pytest --collect-only` via the bundled `assets/vscode_pytest_bdd_collector.py` plugin. Tree nodes surface explicit `collected`, `static_uncollected`, `unbound`, `collection_error`, and `ambiguous` states. Ordinary non-BDD pytest unit tests are excluded from the Gherkin tree and never executed.
- **Exact `nodeid` Selection & Recollection:** Running or debugging a feature, scenario, or individual `Examples:` row passes only verified BDD `nodeid`s after `--` to `python -m pytest` (`shell: false`, zero config file mutation). Stale edits trigger scoped recollection automatically before Run or Rerun; unresolved or unbound targets are refused rather than broadened.
- **Serial Execution Only:** Active `pytest-xdist` (`-n`, `--dist`, `--tx`, `--forked`) and retry/repeat flags (`--reruns`, `--count`, `--force-flaky`) in `addopts`, `PYTEST_ADDOPTS`, or `gherkinPowerTools.pytest.additionalArguments` are explicitly rejected with actionable guidance.
- **Debugging (`debugpy`):** Launches `module: "pytest"` with exact collected `nodeid`s and the selected Python interpreter via `ms-python.debugpy` (or `ms-python.python`) in a distinct debug lifecycle (`mode: "debug"`), preserving prior Run history.
- **Structured Outcomes & Reports:** The bundled `assets/vscode_pytest_bdd_reporter.py` plugin streams bounded NDJSON events to the Execution Inspector, distinguishing `setup`/`teardown`/`collection`/`scenario_body` failures from `step` failures and preserving `xfail`/`xpass` and timing provenance.
  Sensitive `Examples:` columns and output secrets are redacted, and reports export to sanitized Markdown, JSON, and CSV.

---

## Troubleshooting Execution

- **"Behave executable not found" or invalid executable error:** Gherkin PowerTools resolves the runner in strict precedence order: explicit extension setting (`localExecutable` / `behave.execution`), selected VS Code Python interpreter (including Conda or Poetry environments outside the workspace root), local `.venv`/`venv`/`env` fallback, and `PATH`.
  If an explicit executable path or selected interpreter points to a missing file or directory, the extension reports the invalid path directly rather than silently substituting another environment.
- **"Tests are not discovered or do not run":** Ensure your workspace is Trusted. For security reasons, the extension blocks Behave execution in Untrusted (Restricted) workspaces.

- **Tests run but show no output:** Test Explorer runs automatically inject `--no-capture` and `--no-capture-stderr`. If you are using Command Palette Task runs or Debug sessions and need to see `print()` statements, add `--no-capture` to `gherkinPowerTools.behave.additionalArguments`, and verify no conflicting flag suppresses output.
- **Breakpoints not hitting:** Ensure you are clicking the "Debug" icon (bug), not the "Run" icon (play). Confirm your Python extension is active.

---

## Gherkin Execution Inspector

> *Execution Intelligence: Don't just run your tests. Understand them.*

Gherkin Execution Inspector complements the native VS Code **Testing** view and the **Gherkin Health Dashboard** with a dedicated real-time execution analytics workspace directly inside Visual Studio Code. It never launches duplicate test processes: every run and debug session started from the native Test Explorer streams normalized events into a single shared in-memory `ExecutionResultStore`.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-demo.gif" alt="Gherkin Execution Inspector animated demonstration in Light and Dark themes across Overview, Timeline, Examples, and Failures" width="760" />
</div>

### Candidate UI Gallery (Light, Dark, Examples, Failures & Split Editor)

| View | Preview |
| --- | --- |
| **Overview (Light Theme)** | ![Execution Inspector Overview in VS Code Light theme](https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-overview-light.png) |
| **Timeline, Scenario Outline Examples & Parameter Breakdown** | ![Execution Inspector Timeline with Scenario Outline Results and Parameter Breakdown](https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-timeline-examples.png) |
| **Failure Analysis & Clustered Stack Traces** | ![Execution Inspector Failure Analysis and Step Trail](https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-failures.png) |
| **Narrow Split Editor Layout (`540px`)** | ![Execution Inspector responsive narrow split-editor layout](https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-narrow.png) |
| **Overview (Dark Theme)** | ![Execution Inspector Overview in VS Code Dark theme](https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-overview-dark.png) |
| **`pytest-bdd` Overview (Light Theme)** | ![Execution Inspector pytest-bdd Overview in VS Code Light theme](https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-pytest-bdd-light.png) |
| **`pytest-bdd` Overview (Dark Theme)** | ![Execution Inspector pytest-bdd Overview in VS Code Dark theme](https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-pytest-bdd-dark.png) |

```mermaid
flowchart LR
    TE["Native VS Code Testing View\n(GherkinTestController)"] -->|"Behave Run / Debug"| AD["BehaveEventNormalizer\n(assets/vscode_behave_formatter.py)"]
    TE -->|"pytest-bdd Run / Debug"| PAD["PytestBddEventNormalizer\n(assets/vscode_pytest_bdd_reporter.py)"]
    AD -->|"NormalizedExecutionEvent"| ST["ExecutionResultStore\n(Active + latest 5 runs)"]
    PAD -->|"NormalizedExecutionEvent"| ST
    ST --> SB["Gherkin Execution Sidebar\n(3 Native TreeViews)"]
    ST --> WV["Gherkin Execution Inspector\n(Overview · Timeline · Failures)"]
    SC["SymbolCache"] -.->|"Fallback step lookup"| WV
    WV -.->|"Rerun / Debug"| TE
```

### Separation of Responsibilities

| Area | Primary Responsibility |
| --- | --- |
| **Native Testing** | Test discovery, selection, running, debugging (`debugpy`), cancellation, and native gutter/tree result badges. |
| **Gherkin Health Dashboard** | Static source analysis: maintainability, complexity, step reuse, anti-patterns, and branch-isolated history. |
| **Gherkin Execution Inspector** | Live execution monitoring, pass rates, execution maps, step execution timelines, bottleneck profiling, failure clustering, and output inspection. |

### Activity Bar & Native Sidebar (`Gherkin Execution`)

Click the **Gherkin Execution** pulse icon in the VS Code Activity Bar to open three native collapsible views (automatically opening the shared inspector on **Overview** when an execution is available, unless dismissed for the current run):

1. **Current Execution:** Live run status, framework, workspace, progress (`completed / totalSelected`), passed/failed/running/pending/skipped/not-executed/unknown/cancelled counts, elapsed or final duration, a **Capabilities: Limited** notice for partial/unsupported frameworks, and a **Late Diagnostics** indicator when post-terminal events are recorded.
   When no run has executed yet, contextual welcome views guide both empty windows (**Open Folder**) and fresh workspaces (**Open Testing View**, **Open Execution Inspector**, and **Diagnose Workspace**).
2. **Execution Analysis:** Direct synchronized navigation to **Overview**, **Execution Timeline**, **Failures (N)** (with live failure count), and **Execution Output**, with the active section clearly highlighted.
3. **Recent Executions:** Bounded in-memory history of active and recent completed runs (retaining up to 5 completed runs by default), marking the currently inspected run with `Inspecting`. Selecting any run inspects its captured state without interrupting active executions.

### Shared Execution Inspector Editor

Open the shared **Gherkin Execution Inspector** from the **Gherkin Execution** Activity Bar, the native **Testing** toolbar, a `.feature` editor right-click menu (**Gherkin PowerTools -> Open Execution Inspector**), or the **Command Center**.
You can also launch it from the dedicated **Gherkin PowerTools: Execution Inspector** walkthrough (`Welcome: Open Walkthrough...`), the **Python Behave** walkthrough, or the **Command Palette** (`Gherkin PowerTools: Open Execution Inspector`).
Opening the walkthrough never executes tests automatically or forces the Execution Inspector panel open; every action runs only when you explicitly invoke it.
Context-only and internal commands stay hidden from the Command Palette so palette search surfaces only directly runnable actions without duplicate icons or controllers.
All in-page interactions preserve your scroll position automatically, and the toolbar's **Testing / Execution** button toggles smoothly between the native Testing sidebar and the Gherkin Execution sidebar.

- **Overview Tab:**
  - **Run Summary & Key Insights:** Dual-arc pass-rate gauge, live progress bar with an active "Now Running" strip, in-session comparison deltas vs earlier runs, and symmetric interactive **Results** filters (`passed`, `failed`, `skipped`, `pending`).
    Includes **Wall-Clock** overhead, **Latency** (`P50` / `P95`), **Top Bottleneck**, hover/focus popovers, **Rerun / Rerun Failed**, and **Copy Summary** (Markdown).
  - **Execution Map:** Adaptive **List | Grid | Features** views (readable scenario cards for compact sets and dense squircle cells for suites of 1,000+ cases) with pagination and per-view page-size selectors (`20/40/80/160`, `100/200/500`, `5/10/20`).
    Supports contextual sorting (`Order`, `Slowest`, `Failures first` when mixed pass/fail outcomes are visible, `Name`), filter-scoped status chips and `@tag` pills, instant search (`/`), hover popovers, and slowest-scenario amber markers.
  - **Failed Scenarios:** Collapsible, paginated summary with a **`Similar | Scenarios`** toggle, amber vs red distinction for parse/runner errors vs assertion failures, semantic step-count badges (`passed ✓`, `failed ✗`, `skipped`), cleaned exception headlines, and inline **Source**, **Rerun**, and **Debug** actions.
  - **Feature Breakdown:** Collapsible, paginated per-feature health rows with sort options (`Default`, `Failures first`, `Slowest`, `Pass rate`, `Name`), pass-rate bars, durations, toggleable map filtering, and one-click `.feature` source navigation.
  - **Performance & Bottlenecks:** Collapsible three-way switcher (**Total Cost**, **Scenarios**, **Steps**) with ranked color-coded horizontal bars, info popover legend, Python step-implementation **`</>`** source jumps in **Total Cost** and **Steps**, and `.feature` scenario source jumps in **Scenarios**.
- **Timeline Tab:**
  - Automatically defaults to the slowest executed scenario that has recorded steps, with searchable selector, present-only status dropdown with live counts, contextual `Sort` (`Order`, `Slowest`, `Failures` when mixed outcomes are visible, `Name`), one-click **Slowest** jump, `1 / N` counter, clickable scenario tags, and Prev/Next navigation.
  - **Outline Examples** sibling strip (capped at 10 pills with `+N more` / `Show less` toggle, always keeping the active example visible) for instant switching between Scenario Outline rows, scoped strictly by parent outline identity (`outlineKeyByScenarioId`) so same-named outlines under different rules never mix rows.
  - **Scenario Outline Results & Historical Snapshot Fidelity:** Every `Examples:` row preserves its exact source line, block index, row index, and unescaped cell values (including duplicate rows, escaped pipes `\|`, backslashes `\\`, newlines `\n`, Unicode, and blank cells) across AST discovery, `BehaveEventNormalizer`, `ExecutionResultStore`, analytics, and webview rendering.
    Aligned multi-block tables highlight failed rows and latency outliers, expose quick per-row **Inspect Failure**, **Source**, **Rerun**, and **Debug** actions, and keep block headers synchronized with active filters.
    Editing or deleting a `.feature` file after a run leaves historical row values intact, flags stale or deleted source freshness explicitly, clamps shifted line navigation safely, and refuses to broaden reruns.
  - **Scenario Outline Parameter Breakdown:** Scannable pass/fail mini-cards grouped by any structured `Examples:` parameter column (`Group by`), displaying proportional pass/fail bars, pass rates, explicit sample sizes (`n`), small-sample indicators (`n < 3`), and missing/blank parameter counts without causal claims.
    Clicking any value card applies a dedicated exact-column filter pill (`param = value`) without modifying free-text search or shifting `Group by`, keeping sibling values visible for 1-click switching while reconciling cleanly with search and status filters.
  - **Step Execution Timeline:** Grid-aligned duration ruler and horizontal bars with quarter gridlines (using recorded timestamps or sequential duration view), `<1ms` instant step markers, keyword highlighting, and unclipped `Slowest` step badges.
    Defaults automatically to failing or dominant bottleneck steps, with `Step N of M` position badges, `↑`/`↓` keyboard navigation, enriched skipped/pending explanations, info popovers, and **Step Inspector** source actions.
- **Failures Tab:**
  - Automatic **Similar-Failure Clustering** (`N×` groups with compact disambiguation) separated from category filters (**All Failures**, contextual **Runtime Errors** vs **Process Errors**, and **Regressions**), cleaned deduplicated error callouts with direct `ParserError` file/line jumps, neutral similar-failures banners, clickable tags, and `↑`/`↓` keyboard navigation.
  - Interactive **Step Trail** (`<1ms` instant markers), **Assertion Comparison** (`Expected` vs `Actual` diffs for structured and natural `Expected ... but got ...` assertions), collapsible **Stack Trace** with workspace-prioritized clickable frames and inline **Copy Stack**, deduplicated source navigation buttons, and **Rerun / Debug** via `GherkinTestController`.
- **Execution Output Drawer:** Collapsible, searchable, ANSI-stripped output viewer supporting **Complete Run** and always-interactive **Selected Scenario** scopes (clearly explaining when no scenario-scoped output was emitted).
  Includes a collapsible **Late Diagnostics** log whenever late or out-of-order events arrive after a terminal transition, plus a **VS Code Output** shortcut to VS Code's native Test Results panel.
- **Explicit Empty, Unsupported, Cancelled & Error States:** Both the Activity Bar sidebar and the Execution Inspector distinguish `no-run`, `no-selection`, `no-results`, `unsupported`, `cancelled`, `no-failures`, and `process-error` states.
  Each state provides verified actionable shortcuts (**Open Testing View**, **Manage Workspace Trust**, **Diagnose Workspace**, **Execution Settings**, and **View Output**).

### Canonical Status Vocabulary & Symbols

Sidebar views, the Execution Inspector webview, and Markdown summaries share one canonical status vocabulary (`src/executionInspector/vocabulary.ts`) so icons, symbols, and wording never drift:

| Status | Symbol | Meaning |
| --- | :---: | --- |
| **Passed** | `✓` | Executed and passed. |
| **Failed** | `✗` | Executed and failed an assertion or step check. |
| **Process Error** / **Error** | `!` | Runner process, parser, or lifecycle hook failed before or outside normal steps. |
| **Starting** / **Running** | `●` | Runner is initializing or currently executing. |
| **Pending** | `○` | Queued to execute in the active run. |
| **Skipped** | `–` | Explicitly skipped by a tag filter, lifecycle hook, or runner rule. |
| **Not Executed** | `◦` | Selected for the run, but never reached before execution ended. |
| **Unknown** | `◌` | Outcome could not be confirmed by the runner or status token is unrecognized. |
| **Cancelled** | `⊘` | Stopped before completion after the run was cancelled. |
| **Undefined** / **Ambiguous** | `?` / `≈` | No matching step definition or multiple matching step definitions found. |

Localized Gherkin keywords (such as `Dado`, `Cuando`, `Entonces`, `Wenn`, or `Soit`) are always preserved verbatim in step labels, timelines, and Markdown summaries while VS Code UI labels stay consistent across surfaces.

### Execution State Machine & Finalization Invariants

`ExecutionResultStore` and `GherkinTestController` enforce strict terminal state transitions across runs, scenarios, and steps (`src/executionInspector/core.ts` and `src/executionInspector/store.ts`):
- **First Authoritative Terminal Outcome Wins:** Once a run, scenario, or step reaches a terminal state (`passed`, `failed`, `errored`, `cancelled`, `skipped`, `not_executed`, `unknown`, `undefined`, or `ambiguous`), duplicate or conflicting late events (such as a non-zero exit after user cancellation) are recorded under **Late Diagnostics** without overwriting the authoritative outcome.
- **Zero Stranded Active States:** Terminal run transitions finalize every remaining `pending` or `running` scenario and step deterministically, normalize missing `run_errored` error payloads to a non-empty `processError`, and never allow a `run_finished` event with `status: 'passed'` to override recorded failing scenarios.

### Framework Compatibility, Privacy & Known Limitations

- **Framework-Independent Model:** All sidebar and inspector views consume normalized `ExecutionRun`, `ScenarioExecution`, `StepExecution`, and `ExecutionCapabilities` models, powering both built-in **Python Behave** and **`pytest-bdd`** adapters and ready for future frameworks (such as `Cucumber.js`, `Cucumber JVM`, or `Reqnroll`) while gracefully handling unavailable capabilities.
- **Local & Private:** 100% local and offline with zero telemetry, zero external servers, strict nonce CSP, and no automatic capture of HTTP traffic, credentials, or environment variables.
  Output buffers are size-bounded in memory and never persisted to disk.
  Exported Markdown summaries (**Copy Summary**) automatically redact known secret patterns (PEM keys, auth/cookie headers, JWTs, API tokens, credentialed URLs, and home paths) and escape Markdown/HTML characters; pattern-based redaction is best-effort, so review summaries before posting to public channels.
- **Known Limitations:**
  - Execution history is retained in memory for the current VS Code session (latest 5 completed runs plus any active runs).
  - Behave hook durations (`before_scenario`, `after_step`, etc.) and step-scoped stdout capture are not emitted by the default Behave formatter and are omitted rather than fabricated.
  - Structured Expected vs Actual panels appear only when an unambiguous assertion format is reported; otherwise the original error message is displayed verbatim.
