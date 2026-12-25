from behave import given, when, then, register_type, use_step_matcher


def parse_number(text):
    return int(text)


parse_number.pattern = r"\d+"
register_type(Number=parse_number)

use_step_matcher("parse")


@given("the parity ledger is initialized")
def step_init_ledger(context):
    context.values = {"user": "", "balance": 0, "items": 0}


@given('a parse user "{name}" with balance {balance:d}')
def step_parse_user(context, name, balance):
    context.values["user"] = name
    context.values["balance"] = balance


use_step_matcher("cfparse")


@when("items {values:Number+} are added using cfparse")
def step_cfparse_items(context, values):
    context.values["items"] = len(values)


use_step_matcher("re")


@then(r'the regex summary matches "(?P<expected>[^"]+)"')
def step_re_summary(context, expected):
    actual = f"{context.values['user']}:{context.values['balance']}:{context.values['items']}"
    assert actual == expected, f"Expected {expected!r} but got {actual!r}"
