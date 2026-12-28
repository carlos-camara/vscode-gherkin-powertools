# Python `pytest-bdd` Guide

Gherkin PowerTools provides first-class static intelligence, native Test Explorer execution, debugging, Execution Inspector analytics, Health Dashboard metrics, Impact Analysis, and static CLI/SARIF support for **`pytest-bdd`** projects alongside Python Behave.

---

## Verified Toolchain Versions

Gherkin PowerTools validates `pytest-bdd` against pinned minimum and current toolchain pairs in CI (see [Compatibility](compatibility.md#python-bdd-framework--toolchain-matrix) for the full matrix and upstream licenses). It **never auto-installs Python packages**.

| Tier | Python | `pytest` | `pytest-bdd` | `gherkin-official` | Verification |
| --- | --- | --- | --- | --- | --- |
| **Minimum** | `3.10.0` | `8.3.5` | `8.1.0` | `29.0.0` | CI `python-bdd-minimum-matrix` (Linux, Windows) |
| **Current** | `3.13.17` | `9.2.0` | `9.0.1` | `29.0.0+` | CI unit, stable VS Code & release gates (Linux, macOS, Windows) |

- **Plain `pytest` vs. `pytest-bdd`:** Installing `pytest` alone is reported as `missing_pytest_bdd` and is not treated as a supported BDD runtime.
- **Incompatible Major Pairs & Conflicting Plugins:** Mismatched major pairs (for example `pytest 9.x` with `pytest-bdd 8.1.0`) and conflicting BDD plugins (`pytest-gherkin`, `pytest-bdd-ng`) are surfaced as `incompatible_pair` in **Gherkin PowerTools: Diagnose Workspace** (`Alt+Shift+D`).
- **Offline Environments:** Install pinned wheels from a local wheelhouse (`python -m pip install --no-index --find-links <wheelhouse> pytest==9.2.0 pytest-bdd==9.0.1`) and point `gherkinPowerTools.pytest.pythonInterpreter` (or your VS Code Python interpreter) at that environment.

---

## Clean Project Quickstart

Follow these steps to create and verify a minimal `pytest-bdd` project in a clean virtual environment:

### 1. Create a Virtual Environment and Install Pinned Packages

```bash
python -m venv .venv
```

Activate the environment and install a verified pair (current Python 3.10+):

```bash
# Linux / macOS
.venv/bin/python -m pip install pytest==9.2.0 pytest-bdd==9.0.1

# Windows (PowerShell)
.venv\Scripts\python.exe -m pip install pytest==9.2.0 pytest-bdd==9.0.1
```

### 2. Configure `pyproject.toml`

```toml
[tool.pytest.ini_options]
bdd_features_base_dir = "features"
testpaths = ["tests"]
```

### 3. Add a Feature File, Shared Fixture, and Bound Test Module

`features/checkout.feature`:

```gherkin
Feature: Checkout

  Scenario Outline: Apply promotional discount
    Given a cart total of <total>
    When I apply discount code "SAVE10"
    Then the payable total is <expected>

    Examples:
      | total | expected |
      | 100   | 90       |
      | 50    | 45       |
```

`tests/conftest.py`:

```python
import pytest


@pytest.fixture
def cart() -> dict[str, int]:
    return {"total": 0}
```

`tests/test_checkout.py`:

```python
from pytest_bdd import given, parsers, scenarios, then, when

scenarios("checkout.feature")


@given(parsers.parse("a cart total of {total:d}"))
def set_cart_total(cart: dict[str, int], total: int) -> None:
    cart["total"] = total


@when('I apply discount code "SAVE10"')
def apply_discount(cart: dict[str, int]) -> None:
    cart["total"] = int(cart["total"] * 0.9)


@then(parsers.parse("the payable total is {expected:d}"))
def verify_total(cart: dict[str, int], expected: int) -> None:
    assert cart["total"] == expected
```

### 4. Verify Collection and Open in VS Code

```bash
# Linux / macOS
.venv/bin/python -m pytest --collect-only

# Windows (PowerShell)
.venv\Scripts\python.exe -m pytest --collect-only
```

Open the folder in VS Code, trust the workspace, select `.venv` as your Python interpreter (or set `gherkinPowerTools.pytest.pythonInterpreter`), and open the **Testing** sidebar:

- Click the **Refresh** button in **Testing** to run trusted `pytest --collect-only` collection.
- Run or debug the feature, scenario, or an individual `Examples:` row directly from the tree or gutter.
- Run **Gherkin PowerTools: Diagnose Workspace** (`Alt+Shift+D`) at any time to check resolved framework ownership, interpreter path, and `pytest`/`pytest-bdd` versions.

---

## Scenario Bindings & Discovery

Static discovery parses `.feature` files, pytest configuration files (`pyproject.toml`, `pytest.ini`, `setup.cfg`, `tox.ini`), `conftest.py` hierarchies, and Python test modules **without importing or executing workspace Python code** (safe in Restricted Mode).

- **Binding Forms:** Supports explicit `@scenario("path.feature", "Scenario name")` and bulk `scenarios("path.feature")` / `scenarios("dir/")` calls, evaluating explicit `@scenario` bindings ahead of bulk `scenarios()` within the same module.
- **Base Directory Resolution:** Reads `bdd_features_base_dir` from pytest configuration to resolve relative feature paths accurately.
- **Native Test Explorer States:** Because `pytest-bdd` binds scenarios from Python modules, each node displays an explicit state rather than guessing:
  - `collected`: Verified against trusted `pytest --collect-only` with exact pytest `nodeid`s.
  - `static_uncollected`: Bound statically, awaiting trusted collection before **Run** / **Debug** is enabled.
  - `unbound`: `.feature` scenario has no Python `@scenario`/`scenarios()` binding (never falls back to Behave).
  - `collection_error`: Pytest reported a collection failure (for example a broken `conftest.py`) with actionable diagnostics.
  - `ambiguous`: Multiple conflicting framework signals exist; set `gherkinPowerTools.framework` explicitly.

---

## Fixture Scope, Visibility & Shadowing

Gherkin PowerTools models pytest fixture and step visibility statically within each project root so sibling directories and unrelated test modules do not produce false ambiguity:

```mermaid
flowchart LR
    TestMod["Test Module (local fixtures & steps)"] --> LocalImp["Explicit Local Imports"]
    LocalImp --> Conftest["Nearest-to-Root Ancestor conftest.py"]
    Conftest --> Plugins["Static pytest_plugins"]
    Plugins --> TargetFix["Step target_fixture Producers"]
    TargetFix --> Builtins["Built-in pytest & pytest-bdd Fixtures"]
```

- **Strict Parameter Separation:** Python step function parameters are classified distinctly across step parser captures (`parsers.parse` / `cfparse` / `re`), `datatable` / `docstring`, and pytest fixtures (`@pytest.fixture`, `target_fixture`, `@pytest.mark.usefixtures`).
- **Python Navigation:** Press <kbd>F12</kbd> (Go to Definition), hover, or <kbd>Shift+F12</kbd> (Find References) directly inside Python test modules and `conftest.py` files to navigate fixtures with ancestor shadowing awareness and `ScopeMismatch` notices.
- **Zero Runtime Value Capture:** Fixture `repr`, local variables, and `os.environ` are never evaluated or captured automatically in diagnostics, hover cards, events, or exports.

---

## Step Matchers, Generation & Safe Refactoring

- **Matcher Semantics:** Matches `pytest-bdd` defaults faithfully — plain string decorators (`@given("exact {text}")` / `parsers.string`) are case-sensitive literals preserving raw braces; `parsers.parse`, `parsers.cfparse` (including `?`/`+`/`*` cardinality and static `extra_types`), and `parsers.re` (`re.fullmatch` with named groups) are compiled with bounded regex safety.
- **Clean Python 3 Step Generation:** Press <kbd>Ctrl+.</kbd> (<kbd>Cmd+.</kbd> on macOS) on an undefined step (or use **Create all N missing step definitions**) in a trusted workspace to generate clean Python 3 stubs without Behave's `context` parameter, merging imports into existing `from pytest_bdd import ...` statements and targeting the bound test module or shared ancestor `conftest.py`.
- **Safe Scoped Rename (<kbd>F2</kbd>):** Renames static step patterns across Python decorators and bound `.feature` usages (with Refactor Preview on multi-file edits) while atomically refusing ambiguous, custom-parser, dynamic, or unbound renames.

---

## Exact Selection, Ordinary `pytest` Isolation & Debugging

- **Strict BDD `nodeid` Isolation:** Trusted collection (`assets/vscode_pytest_bdd_collector.py`) separates BDD scenarios from ordinary pytest unit tests.
  Execution (`assets/vscode_pytest_bdd_reporter.py`) passes only verified collected BDD `nodeid`s after `--` to `python -m pytest` (`shell: false`, zero user config mutation). Ordinary non-BDD pytest tests never appear in the Gherkin Test Explorer and never execute.
- **Single Row, Duplicate Rows & Custom Parameter IDs:** Individual `Examples:` rows, multi-block tables, duplicate row values, custom `callspec.id` parameter IDs, and parametrized fixture multiplications map to exact `nodeid`s.
  If edits make a cached collection stale, Gherkin PowerTools recollects automatically before running or rerunning and refuses unresolved selections rather than broadening scope.
- **User `-k` / `-m` Filters:** Existing `-k` and `-m` filters in `gherkinPowerTools.pytest.additionalArguments` are preserved; stray positional paths are rejected, and filter conflicts that deselect targeted rows surface explicit diagnostics.
- **Structured Outcomes in Execution Inspector:** Normalized `pytest-bdd` runs distinguish `setup`, `teardown`, `collection`, and `scenario_body` failures from `step` failures, preserve `xfail`, non-strict `xpass`, and strict `xpass` outcomes, and never fabricate `0ms` durations when timings are unavailable.
  Sensitive `Examples:` columns and output secrets are redacted, and reports export cleanly to sanitized Markdown, JSON, and RFC-4180 CSV (with spreadsheet formula neutralization).
- **Integrated Debugging:** Debugging uses the installed `ms-python.debugpy` (with fallback to `ms-python.python`) via `module: "pytest"` and exact collected `nodeid`s. Debug sessions run in a dedicated lifecycle (`mode: "debug"`) without overwriting prior Run results, and disable cleanly with an actionable reason when the debugger, Workspace Trust, or an exact mapping is unavailable.

### Execution Inspector (`pytest-bdd` Light & Dark Themes)

| Theme | Candidate Preview |
| --- | --- |
| **Light Theme** | ![Execution Inspector pytest-bdd Overview in VS Code Light theme](https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-pytest-bdd-light.png) |
| **Dark Theme** | ![Execution Inspector pytest-bdd Overview in VS Code Dark theme](https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/execution-inspector-pytest-bdd-dark.png) |

---

## Serial Execution Limitations & Plugin Guards

Gherkin PowerTools requires **serial execution** for `pytest-bdd` runs so structured scenario/step lifecycle events reconcile accurately without race conditions or duplicate logical case counts.

Before spawning pytest, the extension inspects active options across official pytest config precedence (`-c`/`--config-file` > `pytest.ini` > `.pytest.ini` > `pyproject.toml` > `tox.ini` > `setup.cfg`), `PYTEST_ADDOPTS`, `-o addopts=...`, and `gherkinPowerTools.pytest.additionalArguments`:

- **Rejected Parallel Plugins & Flags:** `pytest-xdist` / `pytest-forked` flags (`-n`, `--numprocesses`, `--dist`, `--tx`, `--maxprocesses`, `--forked`, `--boxed`, `-f`/`--looponfail`).
- **Rejected Retry / Repeat Plugins & Flags:** `pytest-rerunfailures` (`--reruns`), `pytest-repeat` (`--count`), and `pytest-flaky` (`--force-flaky`).
- **No Silent Config Mutation:** Gherkin PowerTools never edits `pyproject.toml` or `pytest.ini` or silently drops your flags. Remove or override the conflicting flag in a dedicated pytest config file (`gherkinPowerTools.pytest.configFile`) for serial VS Code runs.

---

## Mixed Behave + `pytest-bdd` Workspaces & Migration

Both frameworks coexist cleanly in multi-root workspaces and monorepos because ownership, settings, interpreter resolution, and execution caches are strictly scoped per workspace folder:

```json
{
  "gherkinPowerTools.framework": "pytest-bdd",
  "gherkinPowerTools.featureRoots": ["tests/features"],
  "gherkinPowerTools.pytest.rootDir": ".",
  "gherkinPowerTools.pytest.configFile": "pyproject.toml",
  "gherkinPowerTools.pytest.pythonInterpreter": ".venv/bin/python",
  "gherkinPowerTools.pytest.additionalArguments": ["-m", "not slow"]
}
```

- **Resource-Scoped Isolation:** Set `"gherkinPowerTools.framework": "behave"` in a Behave root and `"pytest-bdd"` in a `pytest-bdd` root (or leave `"auto"` when each root has unambiguous static signals). Behave arguments (`behave.additionalArguments`) never leak into pytest invocations and vice versa.
- **Migrating from Behave or Comparing Runs:** You can migrate projects incrementally root by root without changing legacy Behave configurations.
  In Execution Inspector, run comparisons enforce same-project, same-framework cohorts by default (with explicit opt-in parity comparison when reviewing Behave vs. `pytest-bdd` runs in the same workspace), and Health Dashboard / `gherkin-pt` CLI analyze mixed roots statically without importing Python code.

---

## Unsupported Constructs & Static Uncertainty

Because static analysis never imports or executes workspace Python code, certain dynamic patterns cannot be resolved statically:

| Construct | Behavior |
| --- | --- |
| Dynamic `@scenario(get_path(), name)` or runtime-generated step expressions | Marked as **uncertain** (`Partial Static Analysis` in Health Dashboard; `static-analysis-completeness` `info` / SARIF `note`); never emits false `undefined-step` errors. |
| Custom `StepParser` subclasses | Surfaced as uncertain statically; executes normally once collected by trusted pytest. |
| Dynamic `pytest_plugins` computed at runtime | Flagged as partial visibility rather than reporting false missing fixtures. |
| Parallel (`pytest-xdist`) or retry (`pytest-rerunfailures`) modes | Explicitly blocked with actionable guidance before execution (serial mode required). |
| Virtual workspaces (`vscode-vfs://`) & Restricted Mode | Static editing, formatting, linting, navigation, and read-only Dashboard/Inspector remain active; collection, readiness probing, execution, debugging, and code generation are blocked safely. |

---

## Troubleshooting Quick Reference

| Symptom | Cause & Resolution |
| --- | --- |
| `missing_pytest` or `missing_pytest_bdd` in **Diagnose Workspace** | Install a verified pair in the active interpreter (`python -m pip install pytest==9.2.0 pytest-bdd==9.0.1`) or configure `gherkinPowerTools.pytest.pythonInterpreter`. |
| `incompatible_pair` diagnostic | Align major versions (for example `pytest==9.2.0` + `pytest-bdd==9.0.1`, or `pytest==8.3.5` + `pytest-bdd==8.1.0`) and remove conflicting BDD plugins (`pytest-gherkin`, `pytest-bdd-ng`). |
| Scenarios show `static_uncollected` or `unbound` | Ensure scenarios are bound with `@scenario`/`scenarios()` and click **Refresh** in the Testing sidebar inside a trusted workspace to run `pytest --collect-only`. |
| Execution rejected with xdist/retry error | Remove `-n` / `--reruns` / `--count` from `addopts` or configure a serial config via `gherkinPowerTools.pytest.configFile`. |
| `collection_error` referencing `conftest.py` | Fix the import or syntax error in `conftest.py`, then refresh collection in Testing. |
| Mixed workspace reports `ambiguous` framework | Set `"gherkinPowerTools.framework": "pytest-bdd"` or `"behave"` in each workspace folder's `.vscode/settings.json`. |

See the full [Troubleshooting Guide](troubleshooting.md), [Configuration Reference](configuration.md), and [Run and Debug Guide](run_and_debug.md) for additional details.
