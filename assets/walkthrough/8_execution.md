# ▶️ Execute Tests from the Test Explorer

Gherkin PowerTools integrates natively with the **VS Code Testing sidebar**, with no terminal commands needed.

Open the Testing sidebar by clicking the flask icon in the Activity Bar, or run **View: Show Testing** from the Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`).

---

## Live Feature Tree

The sidebar shows a **real-time, structured tree** of your entire workspace:

```text
📁 features/
  📄 login.feature
    ├─ ▶ Scenario: Successful login
    ├─ ▶ Scenario: Failed login (wrong password)
    └─ ▶ Scenario Outline: Login with roles
         ├─ ▶ Row: admin / read-write
         └─ ▶ Row: editor / read-only
```

The tree updates **as you type** (with a 400 ms debounce), with no save required. Add a new scenario and it appears in the sidebar instantly.

---

## Running Tests (Behave & `pytest-bdd`)

Click **▶** next to any item to run it:

- **Feature file**: runs the entire `.feature` file (Behave `<path>`, or exact collected BDD `nodeid`s for `pytest-bdd`)
- **Scenario**: runs only that scenario without broadening scope
- **Example row**: runs only that specific parameterized case

For **`pytest-bdd`** workspaces, click **Refresh** in the Testing sidebar inside a trusted workspace to run `python -m pytest --collect-only` first.
Ordinary non-BDD pytest unit tests stay excluded from the Gherkin tree and never execute, and `pytest-bdd` runs require serial mode (active `pytest-xdist` / retry flags are explicitly guarded rather than silently altering project config).

Live output streams to the VS Code **Test Results** panel with **inline step duration badges** (`✓ 14ms`, `✓ 1.85s 🐢`, `✗ 310ms`, `– skipped`) and **inherited Test Explorer tag filtering** (`@gherkin-tests:@tag`). After completion, each item receives a **pass ✅** or **fail ❌** badge.

---

## Debugging Tests

Click **🐞** next to any item to launch a full VS Code debug session:

- Both Behave and `pytest-bdd` run under **`debugpy`** (the official Python debug adapter)
- Set a breakpoint in any Python step definition or fixture file and execution pauses there while the active step stays highlighted live inside your `.feature` file (without stealing focus from Python)
- VS Code automatically switches to the **Debug Console** where runner output streams in real-time
- Inspect **variables**, **call stack**, and use the **Debug Console** to evaluate expressions
- The spinner clears automatically when the session ends
- **Test Results are not modified**: your previous ✅ / ❌ history is preserved intact after debugging

> 💡 **Tip:** Custom arguments set via **✏️ Edit Args** apply equally to both `▶ Run` and `🐞 Debug` modes.

---

## Custom Arguments (Edit Mode)

Click **✏️** to open the **Edit Args** dialog:

- Enter extra Behave arguments (e.g. `--tags=@wip`, `-D env=staging`) or `pytest-bdd` arguments (e.g. `-k smoke`, `-m "not slow"`)
- Choose **Save to Workspace** to persist them in `settings.json`, or **Just for this session** to apply them to subsequent runs in the current VS Code session
- Updated args are applied automatically to every subsequent `▶ Run` **and** `🐞 Debug` execution until changed or cleared

---

**Zero-Config Environment Discovery:**

By default, the extension integrates securely with the **Microsoft Python extension** to detect your active virtual environment (whether it's Poetry, Pipenv, venv, or Conda) and executes Behave within it automatically. You do not need to configure anything if your Python environment is correctly selected in VS Code.

If you need to override the execution engine entirely (e.g., wrapping Behave inside a docker command), you can configure the base executable securely for your project:

```json
"gherkinPowerTools.behave.execution": {
    "executable": "docker-compose",
    "arguments": ["run", "--rm", "test-runner", "behave"]
}
```

If you need a strictly local machine-specific override (e.g., an absolute path to a Python interpreter or virtual environment), configure `localExecutable` in your **User Settings**:

```json
"gherkinPowerTools.behave.localExecutable": "/home/user/.venv/bin/behave"
```

---

## Gherkin Execution Inspector

Click the **Gherkin Execution** pulse icon in the VS Code Activity Bar to open the live execution analytics sidebar and shared **Gherkin Execution Inspector** editor tab:

- **Overview:** Pass-rate gauge, live "Now Running" strip, hover/focus metric insights, adaptive paginated Execution Map (`List | Grid | Features`) with `@tag` filters, Feature Breakdown, Failed Scenarios (`Similar | Scenarios`) with inline **Source / Rerun / Debug**, and **Performance & Bottlenecks** with one-click jumps to Python step code and `.feature` scenarios.
- **Timeline:** **Step Execution Timeline** defaulting to the slowest executed scenario, contextual `Sort` and `Slowest` jump controls, `<1ms` instant markers, capped **Outline Examples** switcher (`+N more`), **Parameter Breakdown** mini-cards, and Step Inspector.
- **Failures & Output:** Similar-failure clustering, contextual **Runtime Errors** / **Process Errors** filters, direct `ParserError` file/line jumps, step trail, Expected vs Actual diffs, collapsible stack traces, batch **Rerun All Failed**, and ANSI-safe Execution Output drawer with a **VS Code Output** shortcut.
