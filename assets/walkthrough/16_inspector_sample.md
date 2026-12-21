# Sample Feature & Project Layout

Opening this walkthrough never starts a test process, never modifies your workspace files, and never forces the **Execution Inspector** tab open (`gherkinPowerTools.execution.autoOpenInspector` stays `false` by default).

Click **Open Sample Feature** to preview an untitled `.feature` file with both a regular `Scenario` and a parameterized `Scenario Outline` `Examples:` table.

---

## Minimal Sample Behave Project

When you are ready to run real tests in a workspace folder, organize your files like this:

```text
my-bdd-project/
├── features/
│   ├── checkout_inspector_demo.feature
│   └── steps/
│       └── checkout_steps.py
└── .venv/                 (optional virtual environment with behave)
```

Sample Python step definitions (`features/steps/checkout_steps.py`):

```python
from behave import given, when, then

@given("a cart with subtotal {subtotal:d} EUR")
def step_cart_subtotal(context, subtotal):
    context.subtotal = subtotal

@when("standard shipping is calculated")
def step_standard_shipping(context):
    context.total = context.subtotal + 5

@then("the order total should be {expected:d} EUR")
def step_order_total(context, expected):
    assert context.total == expected
```

---

## Fresh Install Without a Project

- **No workspace folder open:** Formatting, linting, highlighting, and previewing the sample `.feature` still work immediately.
- **No runner installed yet:** You can inspect the sample file safely before installing Python or `behave`.
