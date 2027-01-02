# Command Reference

Gherkin PowerTools contributes several commands to improve your workflow. All commands are prefixed with `Gherkin PowerTools:` in the Command Palette.

---

## Command Center
- **Identifier**: `gherkinPowerTools.commandCenter`
- **Where it appears**: Command Palette.
- **Required context**: None from the Command Palette (default keyboard shortcut applies when an active `.feature` editor has focus: `editorLangId == feature`).
- **Input**: None.
- **Result**: Opens a unified QuickPick menu giving access to formatting, Execution Inspector, statistics, running tests, debugging, and workspace diagnostics.
- **Default shortcut**: <kbd>Alt+Shift+G</kbd> (<kbd>Option+Shift+G</kbd> on macOS) in `.feature` files.

---

## Fix All Safe Auto-Fixable Problems
- **Identifier**: `gherkinPowerTools.fixAllSafe`
- **Where it appears**: Command Palette.
- **Required context**: An active `.feature` file.
- **Input**: None.
- **Result**: Automatically applies all non-overlapping, deterministic (semantics-preserving) safe diagnostic Quick Fixes (`missing-colon`, `invalid-keyword`, `scenario-with-examples`, and closing-pipe-only `table-inconsistency` rows where all expected cells are present) across the entire active document without breaking undo history. Missing or extra table cells remain manual Quick Fixes.
- **Default shortcut**: Depends on VS Code's `editor.action.fixAll` shortcut.

---

## Create All Missing Step Definitions
- **Identifier**: `gherkinPowerTools.createAllMissingStepDefinitions`
- **Where it appears**: Command Palette, Command Center (<kbd>Alt+Shift+G</kbd>), and Quick Fix menu (<kbd>Ctrl+.</kbd>) when 2 or more unique `undefined-step` diagnostics exist in the active `.feature` file.
- **Required context**: An active `.feature` file in a trusted workspace.
- **Input**: Prompts for a target Python step file when multiple step files exist (or offers to create one when none exists).
- **Result**: Deduplicates all current-version `undefined-step` diagnostics in the active `.feature` file (resolving dialect `And`/`But`/`*` continuations to their semantic Python decorator types), generates stubs adapted to the target file's active `use_step_matcher(...)`, refreshes `SymbolCache`, and publishes `stepFileChanged` so diagnostics clear immediately.
- **Default shortcut**: None.

---

## Fix All Auto (Internal Code Action)
- **Identifier**: `gherkinPowerTools.fixAllAuto`
- **Where it appears**: Internal Code Action command invoked programmatically with a target document URI.
- **Required context**: Invoked by a Code Action targeting a `.feature` document.
- **Input**: Target `vscode.Uri` (passed internally by the Code Action).
- **Result**: Applies all safe auto-fixable diagnostic edits (`generateSafeFixAllEdit`) for the target document.
- **Default shortcut**: None.

---

## Suppress Gherkin Rule Finding
- **Identifier**: `gherkinPowerTools.suppressFinding`
- **Where it appears**: Internal Code Action (hidden from Command Palette).
- **Required context**: Activated via the `Suppress '<rule-id>'` Quick Fix inside the editor.
- **Input**: `(ruleId, uriString, scopeType?, scopeValue?)` passed internally by the Code Action. Prompts the user for a mandatory reason.
- **Result**: Adds a scoped entry to `.gherkin-pt-suppressions.json` for the given rule and workspace-relative file URI.
- **Default shortcut**: None.

---

## Format Gherkin Document
- **Identifier**: `gherkinPowerTools.format`
- **Where it appears**: Command Palette, Editor Context Menu (Gherkin PowerTools submenu).
- **Required context**: An active `.feature` file.
- **Input**: None.
- **Result**: Formats the active Gherkin document according to your configuration profile (selection formatting uses VS Code's built-in **Format Selection** command via the registered range provider).
- **Related setting**: `gherkinPowerTools.profile`, `gherkinPowerTools.indentation.steps`, etc.
- **Default shortcut**: Depends on VS Code's `editor.action.formatDocument` (e.g., <kbd>Shift+Alt+F</kbd>).

---

## Show Indexing Status
- **Identifier**: `gherkinPowerTools.showIndexingStatus`
- **Where it appears**: Command Palette, Command Center, and status bar item (while indexing or when a background service is degraded).
- **Required context**: None.
- **Input**: None.
- **Result**: Opens a QuickPick showing truthful background indexing readiness (number of ready, active, and failed capabilities without fabricated percentages), offers **Retry Failed Services** only when retryable failures exist, and links to **Diagnose Workspace** and extension output logs.
- **Default shortcut**: None.

---

## Diagnose Workspace
- **Identifier**: `gherkinPowerTools.diagnoseWorkspace`
- **Where it appears**: Command Palette, Editor Context Menu (Gherkin PowerTools submenu).
- **Required context**: An open workspace (the Editor Context Menu and default keyboard shortcut require an active `.feature` file: `editorLangId == feature`).
- **Input**: None.
- **Result**: Analyzes environment versions, workspace layout, discovered feature/step files, indexed definitions, Python extension status, and `.gherkin-powertoolsrc.json` validity. Generates an Output Channel report with a 1-click `Copy Sanitized Report` action.
- **Default shortcut**: <kbd>Alt+Shift+D</kbd> (<kbd>Option+Shift+D</kbd> on macOS) in `.feature` files.

---

## Show Gherkin Health
- **Identifier**: `gherkinPowerTools.showGherkinHealth`
- **Where it appears**: Command Palette, Editor Context Menu (Gherkin PowerTools submenu).
- **Required context**: An open workspace (the Editor Context Menu and keyboard shortcut require an active `.feature` file).
- **Input**: None.
- **Result**: Parses all discovered feature files in the workspace and displays an interactive HTML dashboard containing project health, maintainability, tag impact, and complexity distribution.
- **Default shortcut**: <kbd>Alt+Shift+H</kbd> (<kbd>Option+Shift+H</kbd> on macOS).

---

## Show Impact Details
- **Identifier**: `gherkinPowerTools.showImpactDetails`
- **Where it appears**: CodeLens directly above Python step definitions (also contributed in Command Palette).
- **Required context**: A configured Python Behave or `pytest-bdd` workspace and `gherkinPowerTools.impactAnalysis.enabled` must be true.
- **Input**: Clicking the CodeLens above a step definition.
- **Result**: Opens a QuickPick menu listing all scenarios that use the selected step definition. Selecting a scenario navigates you directly to it.
- **Default shortcut**: None.

---

## Show Developer Metrics
- **Identifier**: `gherkinPowerTools.showMetrics`
- **Where it appears**: Command Palette.
- **Required context**: The `gherkinPowerTools.diagnostics.metricsEnabled` setting must be enabled.
- **Input**: None.
- **Result**: Opens an Output Channel displaying real-time parser performance metrics, cache hit ratios, and AST complexities to aid in developer troubleshooting.
- **Related setting**: `gherkinPowerTools.diagnostics.metricsEnabled`
- **Default shortcut**: None.

---

## Explain Completion Ranking
- **Identifier**: `gherkinPowerTools.diagnostics.explainCompletionRanking`
- **Where it appears**: Command Palette.
- **Required context**: Cursor positioned on a valid step keyword line in an active `.feature` file.
- **Input**: None.
- **Result**: Computes completion rankings on demand and opens a QuickPick menu detailing the semantic and historical factors (text match, semantic match, specificity, local context, tag affinity, and historical usage); selecting an entry prints the full JSON breakdown to the `Gherkin PowerTools: Diagnostics` Output Channel.
- **Default shortcut**: None.

---

## Export History as JSON
- **Identifier**: `gherkinPowerTools.analytics.exportHistory`
- **Where it appears**: Command Palette.
- **Required context**: None.
- **Input**: None.
- **Result**: Opens an untitled JSON editor tab containing the complete snapshot history of your workspace metrics for saving or inspection.
- **Default shortcut**: None.

---

## Clear History
- **Identifier**: `gherkinPowerTools.analytics.clearHistory`
- **Where it appears**: Command Palette.
- **Required context**: None.
- **Input**: None (clears immediately without a confirmation dialog).
- **Result**: Irreversibly deletes all historical metric snapshots for the active workspace.
- **Default shortcut**: None.

---

## Replay Onboarding
- **Identifier**: `gherkinPowerTools.replayOnboarding`
- **Where it appears**: Command Palette.
- **Required context**: None.
- **Input**: None.
- **Result**: Resets the extension's first-run state and triggers the workspace discovery process again, showing the welcome notification if a Python Behave or `pytest-bdd` project is detected.
- **Default shortcut**: None.

---

## Reset Feature Recommendations
- **Identifier**: `gherkinPowerTools.resetContextualRecommendations`
- **Where it appears**: Command Palette.
- **Required context**: None.
- **Input**: None.
- **Result**: Resets dismissed state for contextual discovery features (e.g. project setup hints), allowing them to prompt you again in this workspace.
- **Default shortcut**: None.

---

## Demo Quick Fix (Internal)
- **Identifier**: `gherkinPowerTools.demoQuickFix`
- **Where it appears**: VS Code Walkthrough (also contributed in Command Palette).
- **Required context**: None.
- **Input**: None.
- **Result**: Opens a sample feature file to demonstrate the Quick Fix Code Actions.
- **Default shortcut**: None.

---

## Demo Go to Definition (Internal)
- **Identifier**: `gherkinPowerTools.demoGoToDefinition`
- **Where it appears**: VS Code Walkthrough (also contributed in Command Palette).
- **Required context**: None.
- **Input**: None.
- **Result**: Opens a sample feature file to demonstrate the Go to Definition feature.
- **Default shortcut**: None.

---

## Edit Test Arguments…
- **Identifier**: `gherkinPowerTools.testExplorerEditAndRun`
- **Where it appears**: Testing Sidebar Title Menu (hidden from Command Palette).
- **Required context**: Active Testing view.
- **Input**: Resolves the active editor's workspace folder (or prompts with a workspace folder picker in multi-root workspaces when no unambiguous editor is active) and opens an interactive dialog showing the resolved framework (`Behave` or `pytest-bdd`) and folder name to enter additional runner arguments (for example `--tags=@wip` for Behave or `-k checkout -m smoke` for `pytest-bdd`).
- **Result**: Prompts to save non-sensitive arguments to the active framework's workspace setting (`gherkinPowerTools.behave.additionalArguments` or `gherkinPowerTools.pytest.additionalArguments` via **Save to Workspace**), apply them in memory for the selected folder and framework (**Just for this session**), or clear an override (**Reset to Workspace Settings**).
  Secrets are never persisted to settings, and this command only edits arguments without launching a test run.
- **Related setting**: `gherkinPowerTools.behave.additionalArguments`, `gherkinPowerTools.pytest.additionalArguments`
- **Default shortcut**: None.

---

## Extract Step
- **Identifier**: `gherkinPowerTools.refactor.extractStep`
- **Where it appears**: Code Action / Quick Fix menu (also contributed in Command Palette).
- **Required context**: Multiple selected step lines in a `.feature` file.
- **Input**: Prompts for a new step name, and then presents a file picker to select the target Python step file.
- **Result**: Extracts the selected steps into a new Python step definition, replacing them in the original feature file.
- **Default shortcut**: None (Invoked via <kbd>Ctrl+.</kbd> or <kbd>Cmd+.</kbd> on macOS).

---

## Rename Step
- **Identifier**: `gherkinPowerTools.refactor.renameStep`
- **Where it appears**: Gherkin PowerTools Submenu (dynamic, only when cursor is on a valid Gherkin step) and Command Palette.
- **Required context**: A Gherkin step in a `.feature` file or a Python step decorator string.
- **Input**: Prompts for the new step name.
- **Result**: Renames the step text and updates all usages across `.feature` files and the Python decorator.
- **Default shortcut**: VS Code Native Rename (<kbd>F2</kbd> by default).

---

## Test Execution Commands (Test Explorer / Gutter)

These commands are invoked from the Test Explorer tree, editor gutter play/debug buttons, or the Command Palette.

### Run Feature
- **Identifier**: `gherkinPowerTools.runFeature`
- **Result**: Executes the entire `.feature` file using the workspace folder's resolved Python BDD runner (Behave or `pytest-bdd`).

### Run Scenario
- **Identifier**: `gherkinPowerTools.runScenario`
- **Result**: Executes a single Scenario or Scenario Outline.

### Debug Feature
- **Identifier**: `gherkinPowerTools.debugFeature`
- **Result**: Launches the Python debugger (`debugpy`), attaching it to the Behave or `pytest-bdd` execution of the `.feature` file so execution pauses at breakpoints in step definitions or fixtures.

### Debug Scenario
- **Identifier**: `gherkinPowerTools.debugScenario`
- **Result**: Launches the Python debugger for a single Scenario or Scenario Outline.

### Edit Feature Test Arguments… / Edit Scenario Test Arguments…
- **Identifiers**: `gherkinPowerTools.runFeatureWithArgs` / `gherkinPowerTools.runScenarioWithArgs`
- **Titles**: `Edit Feature Test Arguments…` / `Edit Scenario Test Arguments…`
- **Result**: Opens the edit-only runner arguments dialog for the resolved workspace folder and framework (`Behave` or `pytest-bdd`), prompting for a folder first in multi-root workspaces when no unambiguous editor is active. Updates session memory or Workspace Settings for future runs without launching a test process.

---

## Gherkin Execution Inspector Commands

These commands control the dedicated **Gherkin Execution** Activity Bar sidebar and the shared **Gherkin Execution Inspector** editor panel.

### Open Execution Inspector
- **Identifier**: `gherkinPowerTools.execution.openInspector`
- **Where it appears**: Command Palette, Command Center, `.feature` Editor Context Menu (`Gherkin PowerTools` submenu), Gherkin Execution sidebar toolbar, native Testing sidebar toolbar.
- **Result**: Opens or reveals the shared **Gherkin Execution Inspector** editor tab without starting a test execution.

### Inspect Latest Execution
- **Identifier**: `gherkinPowerTools.execution.inspectLatest`
- **Where it appears**: Command Palette, Current Execution view toolbar.
- **Result**: Selects the latest active or completed run and opens the Overview tab.

### Inspect Test Execution
- **Identifier**: `gherkinPowerTools.execution.inspectTestItem`
- **Where it appears**: Native Testing view item context menu (`test/item/context`; hidden from Command Palette).
- **Result**: Opens the shared Execution Inspector directly on the selected scenario or Scenario Outline example row (opening Failures if failed, or Timeline otherwise).

### Show Execution Overview / Timeline / Failures / Output
- **Identifiers**: `gherkinPowerTools.execution.showOverview`, `gherkinPowerTools.execution.showTimeline`, `gherkinPowerTools.execution.showFailures`, `gherkinPowerTools.execution.showOutput`
- **Where it appears**: Command Palette, Execution Analysis sidebar view.
- **Result**: Opens or switches the shared Execution Inspector directly to the corresponding tab or opens the Execution Output drawer.

### Clear Recent Executions
- **Identifier**: `gherkinPowerTools.execution.clearHistory`
- **Where it appears**: Command Palette, Recent Executions view toolbar.
- **Result**: Clears completed runs from in-memory history without removing or interrupting active executions.

### Refresh Execution Views
- **Identifier**: `gherkinPowerTools.execution.refreshSidebar`
- **Where it appears**: Command Palette, Current Execution & Recent Executions view toolbars.
- **Result**: Immediately refreshes all Gherkin Execution sidebar views.

### Open Execution Inspector Sample Feature
- **Identifier**: `gherkinPowerTools.execution.openSampleFeature`
- **Where it appears**: Execution Inspector Walkthrough and Command Palette.
- **Result**: Opens a read-only untitled sample `.feature` file with a Scenario and a `Scenario Outline` `Examples:` table beside the active editor without writing files to disk, starting test execution, or opening the Execution Inspector panel.
