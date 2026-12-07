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
| **Edit Feature/Scenario...** | Prompt for extra Behave arguments before running or debugging |

### 🛠️ Step Definitions

| Action | What it does |
|--------|-------------|
| **Create Step Definition** | Generate a Python stub for the undefined step at the cursor |

### 📊 Analysis

| Action | What it does |
|--------|-------------|
| **Show Gherkin Health** | Open the interactive Gherkin Health & Anti-pattern dashboard |
| **Diagnose Workspace** | Run a full diagnostic report: step cache status, glob coverage, parsing errors |

---

> **Tip:** Every action in the Command Center is also available as an individual VS Code command — you can bind any of them to a custom keyboard shortcut via `Keyboard Shortcuts` (`Cmd+K Cmd+S`).
