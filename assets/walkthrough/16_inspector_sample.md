# Sample Feature & Project Layout

Opening this walkthrough never starts a test process, never modifies your workspace files, and never forces the **Execution Inspector** tab open (`gherkinPowerTools.execution.autoOpenInspector` stays `false` by default).

Click **Open Sample Feature** to preview an untitled `.feature` file with both a regular `Scenario` and a parameterized `Scenario Outline` `Examples:` table.

---

## Minimal Sample Project (Behave or `pytest-bdd`)

When you are ready to run real tests in a workspace folder, organize a Behave project like this (for `pytest-bdd`, bind the same `.feature` from `tests/test_checkout.py` using `scenarios(...)` or `@scenario(...)`):

```text
my-bdd-project/
├── features/
│   ├── checkout_inspector_demo.feature
│   └── steps/
│       └── checkout_steps.py
└── .venv/                 (optional virtual environment with behave or pytest-bdd)
```

Sample Python Behave step definitions (`features/steps/checkout_steps.py`):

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

@given('a "{tier}" customer with cart subtotal {subtotal:d} {currency}')
def step_tier_customer(context, tier, subtotal, currency):
    context.tier = tier
    context.subtotal = subtotal
    context.currency = currency

@when("checkout pricing is evaluated")
def step_evaluate_pricing(context):
    discounts = {"standard": 0, "silver": 5, "gold": 10}
    context.final_total = context.subtotal - discounts.get(context.tier, 0)

@then("the final total should be {expected:d} {currency}")
def step_final_total(context, expected, currency):
    assert context.final_total == expected and context.currency == currency
```

---

## Fresh Install Without a Project

- **No workspace folder open:** Formatting, linting, highlighting, and previewing the sample `.feature` still work immediately.
- **No runner installed yet:** You can inspect the sample file safely before installing Python, `behave`, or `pytest-bdd`.
