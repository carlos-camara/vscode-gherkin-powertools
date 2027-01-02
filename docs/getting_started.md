# Getting Started

> Gherkin PowerTools requires **no configuration** to start formatting and linting your Gherkin files.

---

## 1. Installation

The fastest way to install is via the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools) (or the [Open VSX Registry](https://open-vsx.org/extension/carloscamara/vscode-gherkin-powertools) in Cursor, Windsurf, VSCodium, and Antigravity):

1. Open Visual Studio Code.
2. Open the Extensions panel: <kbd>Ctrl+Shift+X</kbd> (<kbd>Cmd+Shift+X</kbd> on macOS).
3. Search for **"Gherkin PowerTools"**.
4. Click **Install**.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/install.gif" alt="Installation from the VS Code Marketplace" width="680" />
</div>

### Offline or Manual VSIX Installation

If you are working in an air-gapped environment, testing a release candidate, or pinning an exact version from [GitHub Releases](https://github.com/carlos-camara/vscode-gherkin-powertools/releases):

1. Download the `.vsix` package from the release assets.
2. Open the **Extensions** panel (<kbd>Ctrl+Shift+X</kbd> / <kbd>Cmd+Shift+X</kbd>), click the `...` (**Views and More Actions**) menu in the top-right corner, and choose **Install from VSIX...**.
3. Select the downloaded `.vsix` file (or run `code --install-extension gherkin-powertools-<version>.vsix` from a terminal).

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/install-vsix.gif" alt="Manual installation from a VSIX package" width="680" />
</div>

---

## 2. Your First `.feature` File

Once installed, open any `.feature` file in your workspace. The extension activates automatically.

You immediately get:
- **Built-in TextMate & Semantic Highlighting** for keywords, `#` comments, `@tags`, `<placeholders>`, strings, numbers, tables, and embedded JSON/XML DocStrings.
- **Document Outline & AST Semantic Folding** to navigate and collapse Features, Rules, Scenarios, Examples, Data Tables, DocStrings, and `#` comment blocks.
- **Native Editor Ergonomics** including live on-type table auto-alignment (`|` and `Enter`), `#` line comments (`Toggle Line Comment`), auto-closing pairs (`"..."`, `<...>`, `"""`), and smart auto-indentation after block headers.

---

## 3. Formatting

Try out both live table alignment and the AST-powered document formatter:

- **Live Table Alignment (Enabled by Default):** Type `|` to close any cell or press <kbd>Enter</kbd> at the end of a Data Table or `Examples:` row to align columns automatically as you type.
- **Format Document (macOS):** <kbd>Shift+Option+F</kbd>
- **Format Document (Windows / Linux):** <kbd>Shift+Alt+F</kbd>
- Or open the Command Palette and type **Format Document**.
- Or right-click in the editor and select **Gherkin PowerTools > Format Gherkin Document**.

> [!NOTE]
> The formatter silently skips invalid documents when triggered automatically (e.g., Format on Save) so your typing flow is not interrupted.
> If you explicitly request formatting (via shortcut or Command Palette) on an invalid document, you will see a non-intrusive notification explaining why it could not format.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/formatter.gif" alt="Formatter - full document alignment" width="680" />
</div>

---

## 4. Diagnostics & Quick Fixes

Write an invalid keyword, or leave out a colon `:` after `Scenario`. The real-time linter will underline the error.
Place your cursor anywhere on the line with the underlined text and press <kbd>Ctrl+.</kbd> (<kbd>Cmd+.</kbd> on macOS) or click the lightbulb to apply a Quick Fix.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/linter.gif" alt="Linter - flags structural errors as you type" width="680" />
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/auto-corrections.gif" alt="Quick Fix - correct keyword typos with one keypress" width="680" />
</div>

---

## 5. Python Behave & `pytest-bdd` Setup (Optional)

When you open a workspace with Behave or `pytest-bdd` definitions, Gherkin PowerTools detects project ownership statically without executing workspace code:

- **Python Behave:** Press <kbd>F12</kbd> from a step or `@tag`/`@fixture.*` in your `.feature` file to jump to Python step definitions or `environment.py` hooks/fixtures; hover for signatures and row previews; type `Given`/`When`/`Then` or `@` for step and tag autocompletion.
- **Python `pytest-bdd`:** Static discovery resolves `@scenario`/`scenarios()` bindings, `bdd_features_base_dir`, `conftest.py` fixture visibility, and `literal`/`parse`/`cfparse`/`re` step matchers automatically.
  To run or debug `pytest-bdd` scenarios in a trusted workspace, install a verified `pytest` + `pytest-bdd` pair (for example `pytest==9.2.0` + `pytest-bdd==9.0.1` on Python `3.10+`), select that interpreter, and click **Refresh** in the **Testing** sidebar to run trusted `pytest --collect-only` collection.
  See the [Python `pytest-bdd` Guide](pytest_bdd.md) for a clean project quickstart, mixed-workspace config, and serial-execution limits.

---

## Workspace Trust (Restricted Mode)

Gherkin PowerTools strictly adheres to VS Code's **Workspace Trust** model to keep you safe from executing untrusted code. When you open a repository in Restricted Mode, the extension will adapt its capabilities intelligently:

| Capability | Status in Restricted Mode | Rationale |
|---|---|---|
| **Syntax Highlighting** | ✅ Available | Completely safe, relies on the built-in TextMate grammar and static editor decorations without executing workspace code. |
| **Semantic Folding & Native Editing** | ✅ Available | Safe static AST folding and `language-configuration.json` rules (`#` comments, auto-closing pairs, auto-indent). |
| **Document Formatting** | ✅ Available | Completely safe, relies on static AST rules without executing workspace code. |
| **Gherkin Linter & Diagnostics** | ✅ Available | Safe static parsing to detect structural typos and missing colons. |
| **Behave & `pytest-bdd` Static Discovery** | ✅ Available | Safe static Python AST parsing (does not `import` or execute your Python files). |
| **Create Step Definition** | ❌ Disabled | Generating Python code is restricted. Quick Fixes will show as disabled. |
| **Batch Create Definitions** | ❌ Disabled | Creating bulk Python definitions requires trust. |
| **Rename Step** | ❌ Disabled | Renaming steps mutates Python code. |
| **Extract Step** | ❌ Disabled | Refactoring into Python definitions requires trust. |
| **Collect, Run & Debug Behave / `pytest-bdd`** | ❌ Disabled | Executing test commands, readiness probes, and pytest collection requires trust. |

Disabled actions will display a clean, native VS Code tooltip or a notification containing a "Manage Workspace Trust" button, ensuring you are never left guessing why a capability is unavailable.

---

> [!WARNING]
> **Workspace Folder Required:** To use Python Behave or `pytest-bdd` collection, execution, and step generation features, you **must** have a valid Workspace Folder opened in VS Code.
> Attempting to run tests or generate steps for standalone `.feature` files outside of an active workspace is explicitly blocked for security and context-resolution reasons.

On your first run in a Python workspace, the **First-Run Onboarding Experience** automatically detects if it is a Behave or `pytest-bdd` project. If detected, a welcome notification will appear, providing a quick summary of the features found and direct links to the Walkthrough and Project Health Dashboard.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/onboarding.gif" alt="First-Run Onboarding Experience" width="680" />
</div>

To generate your first Python step, write an undefined step in your `.feature` file, press <kbd>Ctrl+.</kbd> (<kbd>Cmd+.</kbd> on macOS), and select **Create empty step definition**.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/create-step.gif" alt="Quick Fix - generate a Python stub for an undefined step" width="680" />
</div>

You can also view the exact **Blast Radius** of your step definitions via interactive CodeLenses that appear directly above your Python functions, showing exactly how many scenarios will be impacted by a change.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/impact-analysis.gif" alt="Impact Analysis - Blast Radius CodeLens" width="680" />
</div>

### First Run: What to Expect

- **No folder opened:** The **Gherkin Execution** sidebar shows an **Open Folder** welcome view; single loose `.feature` files still get formatting, highlighting, folding, and linting.
- **Fresh workspace before your first run:** Opening the **Gherkin Execution** sidebar or **Open Execution Inspector** displays an explicit **No Execution Yet** empty state with **Open Testing View** and **Diagnose Workspace** actions rather than a blank panel.
- **Without Python, Behave, or `pytest-bdd` installed:** Formatting, linting, syntax highlighting, semantic folding, Outline, Gherkin Health Dashboard, and the standalone CLI all work immediately with zero Python requirement.
- **Guided Execution Inspector onboarding:** Open **Welcome: Open Walkthrough...** and choose **Gherkin PowerTools: Execution Inspector** to preview a read-only sample `.feature` and walk through native Testing, Overview, Timeline, Failures, and capability limits without running tests automatically or forcing panels open.

To run your tests, simply open the **Testing** panel in the VS Code sidebar. The extension automatically detects your Scenarios and lets you run, debug, and visually track them in real-time.
To monitor live progress, interactive execution maps, step timelines, and clustered failures, click the **Gherkin Execution** icon in the Activity Bar ([Gherkin Execution Inspector](run_and_debug.md#gherkin-execution-inspector)).

---

## 6. Command Center & Context Menus

If you ever forget a command or shortcut, press <kbd>Alt+Shift+G</kbd> inside any `.feature` file (or open the Command Palette with <kbd>Ctrl+Shift+P</kbd> / <kbd>Cmd+Shift+P</kbd> and search for **Gherkin PowerTools: Command Center**).
Built-in shortcuts inside `.feature` editors also include <kbd>Alt+Shift+H</kbd> (**Show Gherkin Health**) and <kbd>Alt+Shift+D</kbd> (**Diagnose Workspace**).

This opens an interactive quick-pick menu that groups all the extension's capabilities (formatting, running tests, diagnosing workspace, viewing statistics) into one unified searchable list.

**Editor Context Menus:** You can also access many of these features quickly by right-clicking anywhere in a `.feature` file to open the **Gherkin PowerTools** submenu (which includes **Format Gherkin Document**, **Open Execution Inspector**, **Diagnose Workspace**, and **Show Gherkin Health**).
Additionally, if you right-click directly on a valid Gherkin step, a dynamic **Rename Step** option will appear within the **Gherkin PowerTools** submenu, allowing you to instantly rename the step across your entire workspace.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/command-center.gif" alt="Command Center" width="680" />
</div>

---

## 7. Command Line Interface (CLI)

Gherkin PowerTools includes a powerful CLI (`@carlos-camara/gherkin-pt`) that brings the Workspace Intelligence Engine directly to your terminal or CI/CD pipelines.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/cli.gif" alt="Command Line Interface execution" width="680" />
</div>

Run diagnostics, extract metrics, and enforce formatting headless:

```bash
npx @carlos-camara/gherkin-pt analyze
npx @carlos-camara/gherkin-pt format --check
```

---

## 8. Contextual Feature Discovery

To help you get the most out of Gherkin PowerTools without getting in your way, the extension includes a non-intrusive **Contextual Feature Discovery** engine.

As you work, the engine analyzes your actions locally (e.g., struggling with table alignment, or leaving a step undefined for a while) and surfaces lightweight contextual popups (like "Did you know you can auto-format this?" or "Would you like to generate this step?"). (Note: This is distinct from the static *BDD Anti-pattern Detection Engine* which runs globally via the Dashboard).

You can always dismiss these suggestions or click "Don't show again" to permanently silence a specific recommendation.

---

## Next Steps

Explore the full capabilities:
- [Gherkin Editing](gherkin_editing.md) (Formatting, Semantic Folding & Navigation)
- [Diagnostics & Quick Fixes](diagnostics_and_fixes.md) (Linter & Anti-Patterns)
- [Python Behave](python_behave.md) (Navigation & Generation)
- [Python `pytest-bdd`](pytest_bdd.md) (Quickstart, Bindings, Fixtures & Execution)
- [Run and Debug](run_and_debug.md) (Test Explorer)
- [Command Line Interface (CLI)](cli.md) (Headless Execution & CI/CD)
- [Configuration Reference](configuration.md)
- [Configuration Profiles](configuration_profiles.md) (Team Baselines)
