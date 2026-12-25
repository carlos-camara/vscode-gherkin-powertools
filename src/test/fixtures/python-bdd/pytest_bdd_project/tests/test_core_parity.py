from pytest_bdd import given, parsers, scenarios, then, when

scenarios("core_parity.feature", "outlines_and_duplicates.feature")


@given("the parity ledger is initialized")
def step_init_ledger(ledger):
    ledger["user"] = ""
    ledger["balance"] = 0
    ledger["items"] = 0
    ledger["literal"] = ""


@given("a literal step with {raw_braces}")
def step_literal_braces(ledger):
    ledger["literal"] = "{raw_braces}"


@given(parsers.parse('a parse user "{name}" with balance {balance:d}'))
def step_parse_user(ledger, name, balance):
    ledger["user"] = name
    ledger["balance"] = balance


def parse_number(text):
    return int(text)


parse_number.pattern = r"\d+"


@when(parsers.cfparse("items {values:Number+} are added using cfparse", extra_types={"Number": parse_number}))
def step_cfparse_items(ledger, values):
    ledger["items"] = len(values)


@then(parsers.re(r'the regex summary matches "(?P<expected>[^"]+)"'))
def step_re_summary(ledger, account_tier, expected):
    actual = f"{ledger['user']}:{ledger['balance']}:{ledger['items']}:{ledger['literal']}:{account_tier}"
    assert actual == expected, f"Expected {expected!r} but got {actual!r}"


@given("a failing setup fixture is requested")
def step_broken_setup(broken_setup):
    assert broken_setup is not None


@given("a failing teardown fixture is requested")
def step_broken_teardown(broken_teardown):
    assert broken_teardown == "ready"


@then("the teardown body step succeeds")
def step_teardown_body_ok():
    assert True


@given("a parametrized execution mode is active", target_fixture="active_mode")
def step_parametrized_mode(execution_mode):
    return execution_mode


@then("the execution mode is non-empty")
def step_mode_non_empty(active_mode):
    assert active_mode in ("fast", "strict")


@given(parsers.parse('outline account "{label}" has quota {quota:d}'), target_fixture="outline_state")
def step_outline_account(label, quota):
    return {"label": label, "quota": quota}


@then(parsers.parse("outline quota {quota:d} is within limit {limit:d}"))
def step_outline_limit(outline_state, quota, limit):
    assert outline_state["quota"] == quota
    assert quota <= limit, f"Quota {quota} exceeds limit {limit} for {outline_state['label']}"
