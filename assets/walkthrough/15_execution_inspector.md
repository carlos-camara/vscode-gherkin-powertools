# Monitor Runs in the Execution Inspector

The **Gherkin Execution Inspector** works directly on top of the native **VS Code Testing** controller. You keep one test tree and one runner while gaining live execution visibility, step-level timelines, and failure grouping.

---

## Where to Find It

- **Activity Bar:** Click the **Gherkin Execution** pulse icon to view **Current Execution**, **Execution Analysis**, and **Recent Executions**.
- **Native Testing View:** Click the pulse icon in the Testing view title bar, or right-click any scenario and choose **Inspect Test Execution**.
- **Feature Editor:** Right-click inside any `.feature` file and select **Gherkin PowerTools -> Open Execution Inspector**.
- **Command Palette & Command Center:** Run **Gherkin PowerTools: Open Execution Inspector** (or press `Alt+Shift+G` inside a `.feature` file).

---

## First-Run Workflow

1. **Open a project folder** containing `.feature` files (if no folder is open, the sidebar prompts you to open one first).
2. **Run a Behave or `pytest-bdd` test from VS Code Testing** (for `pytest-bdd`, click **Refresh** first to run trusted `pytest --collect-only` collection; then run a feature, scenario, or `Scenario Outline` example row).
3. **Inspect live results:** Switch between **Overview** (pass rate, framework identity, execution map, bottlenecks), **Timeline** (step waterfall and `Scenario Outline` results table), **Failures** (grouped `step` vs `setup`/`teardown`/`scenario_body` causes, `xfail`/`xpass`, diffs, and stack links), and the **Output** drawer.

---

## Unsupported Frameworks & Restricted Mode

- **Restricted Mode:** Untrusted workspaces disable process execution and debugging while keeping read-only inspection safe. Trust the workspace via **Manage Workspace Trust** when you are ready to run tests.
- **Unsupported or partial frameworks:** Execution Inspector honors each framework's declared capabilities. When a framework does not report step durations, row-level reruns, or debugging, unsupported actions stay clearly disabled and explained instead of failing silently. Run **Gherkin PowerTools: Diagnose Workspace** to verify your environment setup.
