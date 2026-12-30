# 🛠️ Command Center

Everything Gherkin PowerTools can do, from a single searchable menu.

**How to open:**

- Press `Alt+Shift+G` (`Option+Shift+G` on macOS) inside any `.feature` editor
- Or open the Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`) → `Gherkin PowerTools: Command Center`

---

## Available Actions

### 🎨 Formatting

| Action | What it does |
|--------|-------------|
| **Format Gherkin Document** | Reformat the entire active `.feature` file using the AST engine |

### ▶️ Execution

| Action | What it does |
|--------|-------------|
| **Run Feature** | Execute the entire active `.feature` file via the Test Explorer engine |
| **Run Scenario** | Execute the scenario at the current cursor position |
| **Debug Feature** | Launch a `debugpy` debug session for the entire feature |
| **Debug Scenario** | Launch a `debugpy` debug session for the scenario at the cursor |
| **Edit Feature/Scenario...** | Prompt for extra Behave or `pytest-bdd` arguments before running or debugging |
| **Open Execution Inspector** | Monitor live runs, step timelines, Scenario Outline results, and failures |

### 🛠️ Step Definitions

| Action | What it does |
|--------|-------------|
| **Create Step Definition** | Generate a Python stub for the undefined step at the cursor |
| **Create All Missing Step Definitions** | Generate Python stubs for all undefined steps in the active `.feature` file |

### 📊 Analysis

| Action | What it does |
|--------|-------------|
| **Show Gherkin Health** | Open the interactive Gherkin Health & Anti-pattern dashboard |
| **Diagnose Workspace** | Run a full diagnostic report: step cache status, glob coverage, runtime readiness, and parsing errors |
| **Show Indexing Status** | Inspect background readiness, degraded/stale services, or retry indexing |

---

> **Tip:** Every action in the Command Center is also available as an individual VS Code command, so you can bind any of them to a custom keyboard shortcut via `Keyboard Shortcuts` (`Cmd+K Cmd+S`).
