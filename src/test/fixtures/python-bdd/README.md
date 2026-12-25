# Real Python BDD Parity Fixtures

Self-contained, offline fixture projects used by `src/test/suite/pythonBddFixtureContracts.test.ts` to verify parser, scope, collection, hook, outline, status, and selection parity across **Behave** and **pytest-bdd**.

## Behave Fixture (`behave_project/`)

Covers `parse`, `cfparse` (with `register_type`), `re`, duplicate scenario names across features, multi-block `Scenario Outline` tables with duplicate rows and escaped pipes (`\|`), `@skip`, deliberate assertion failure, and `before_scenario` / `after_scenario` hook failures.

```bash
cd src/test/fixtures/python-bdd/behave_project
python -m behave --tags=@passing
python -m behave --tags=@outline
```

## pytest-bdd Fixture (`pytest_bdd_project/`)

Covers literal `{raw_braces}` steps, `parsers.parse`, `parsers.cfparse` (with `extra_types`), `parsers.re`, `target_fixture`, nested `conftest.py` fixture overrides, `@scenario` and bulk `scenarios()`, duplicate scenario names, multi-block `Scenario Outline` tables with duplicate rows and escaped pipes, fixture parametrization (`fast` / `strict`), `skip`, `xfail`, non-strict `xpass`, strict `xpass`, fixture setup/teardown failures, and an ordinary non-BDD pytest sentinel (`tests/test_ordinary_sentinel.py`).

```bash
cd src/test/fixtures/python-bdd/pytest_bdd_project
python -m pytest tests/test_ordinary_sentinel.py -q
python -m pytest -m passing
python -m pytest -m outline
```

*Note: Automated extension tests never access the network or auto-install Python packages. When `pytest-bdd` is installed in the selected Python environment (`pytest==9.2.0` + `pytest-bdd==9.0.1` or `pytest==8.3.5` + `pytest-bdd==8.1.0`), the contract suite executes real `pytest-bdd` collection and runs; otherwise it verifies the explicit missing-package failure path.*
