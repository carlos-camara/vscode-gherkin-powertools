# Run and Debug (Test Explorer)

Gherkin PowerTools integrates directly with the native VS Code **Testing** sidebar to let you run and debug your Behave scenarios without ever touching the terminal.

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
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/run-demo.gif" alt="Run a Behave scenario from Test Explorer" width="600" height="340" />
</div>

### Running Individual Example Rows

Version 1.7.8 introduced the ability to run or debug specific data rows within a `Scenario Outline`. You will see "Run" and "Debug" icons directly in the editor's gutter for each row under the `Examples:` table. This allows you to isolate and test specific datasets without running the entire matrix.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/examples-run.gif" alt="Run a specific example row inside a Scenario Outline" width="600" height="340" />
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
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/live-tracking.gif" alt="Live Step Tracking animating the execution of a Gherkin scenario" width="600" height="340" />
</div>

### Inline Step Duration Badges (Live Performance Lens)
As each step completes during a Test Explorer **Run**, Gherkin PowerTools displays a subtle inline duration badge at the end of the executed step line in your `.feature` editor:
- Passed step: `✓ 14ms`
- Slow step (exceeding `gherkinPowerTools.execution.slowStepThresholdMs`, default `1000` ms): `✓ 1.85s 🐢`
- Failed step: `✗ 310ms`
- Skipped step: `○ skipped`

Badges automatically clear when you start a new run or edit the `.feature` file, and can be toggled with `gherkinPowerTools.execution.showStepDurations`.

### Final Context State (Context Snapshot)
When a scenario finishes executing, Gherkin PowerTools automatically inspects the Behave `context` object and extracts all variables that were dynamically set during the run. This snapshot is formatted and injected directly into the **Test Results** output, allowing you to easily verify your test data state without needing to attach a debugger.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/context-snapshot.gif" alt="Context Snapshot showing Behave variables in the Test Output" width="600" height="340" />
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
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/debug-demo.gif" alt="Debug a Behave scenario" width="600" height="340" />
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

### Edit Behave Arguments
If you need to adjust Behave arguments on the fly (e.g., adding `--tags=@wip`), use the **Edit Behave Args** button in the Test Explorer toolbar. You can choose **Just for this session** (applies to subsequent runs until changed) or **Save to Workspace** (persists to `gherkinPowerTools.behave.additionalArguments`), then launch your test run normally.

---

## Remote Workspaces (Dev Containers, WSL, SSH)

Gherkin PowerTools fully supports remote development environments. Because the extension executes the configured command directly in the workspace, Behave tests will seamlessly run inside your Docker container, WSL instance, or remote SSH machine exactly as they do locally.
No additional configuration is required, just ensure Behave is installed in the remote environment's Python path.

---

## Troubleshooting Execution

- **"Behave executable not found":** By default, Gherkin PowerTools automatically detects local virtual environments (like `.venv`, `venv`, `env`).
  If your environment is elsewhere, ensure it is selected in the VS Code status bar and that `behave` is installed in it.
  If you need to manually specify a path for a non-standard setup, you can use the `gherkinPowerTools.behave.localExecutable` in your User Settings to point to the absolute path of your Behave executable (e.g., `.venv/bin/behave`).
- **"Tests are not discovered or do not run":** Ensure your workspace is Trusted. For security reasons, the extension blocks Behave execution in Untrusted (Restricted) workspaces.

- **Tests run but show no output:** Test Explorer runs automatically inject `--no-capture` and `--no-capture-stderr`. If you are using Command Palette Task runs or Debug sessions and need to see `print()` statements, add `--no-capture` to `gherkinPowerTools.behave.additionalArguments`, and verify no conflicting flag suppresses output.
- **Breakpoints not hitting:** Ensure you are clicking the "Debug" icon (bug), not the "Run" icon (play). Confirm your Python extension is active.
