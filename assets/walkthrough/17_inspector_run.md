# Run Scenarios from Native VS Code Testing

The **Execution Inspector** sits on top of the native VS Code **Testing** controller. There is no second test tree and no duplicate runner process.

---

## On-Demand Execution (Behave & `pytest-bdd`)

1. Open the **Testing** view in the Activity Bar (or click **Open Testing View**).
2. Expand your workspace feature tree to see Features, Rules, Scenarios, and individual `Scenario Outline` example rows. For **`pytest-bdd`** folders, click **Refresh** in Testing to run trusted `pytest --collect-only` collection before running.
3. Click **Run** (play icon) or **Debug** (bug icon) on any node you choose. Nothing executes automatically until you start a run.

---

## Handling Missing Runners & Restricted Mode

- **Missing Python, `behave`, or `pytest-bdd`:** If no runner is installed, a package is missing (`missing_behave`, `missing_pytest`, `missing_pytest_bdd`), or versions are incompatible, Test Explorer reports a clear diagnostic instead of leaving a hanging run.
- **Verify your environment first:** Run **Diagnose Workspace** (`Gherkin PowerTools: Diagnose Workspace`) to inspect detected framework ownership, interpreters, feature/step discovery, and configuration validity.
- **Restricted Mode (Untrusted Workspace):** Test collection, execution, and debugging stay disabled until you trust the folder via **Manage Workspace Trust**, while static editing and read-only inspection remain safe.
