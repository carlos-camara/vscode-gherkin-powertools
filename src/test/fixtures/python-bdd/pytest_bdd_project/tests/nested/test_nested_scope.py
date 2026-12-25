from pytest_bdd import parsers, scenario, then


@scenario("nested_scope.feature", "Nested conftest overrides root account tier fixture")
def test_nested_conftest_override():
    pass


@then(parsers.parse('the resolved tier equals "{expected}"'))
def step_check_resolved_tier(resolved_tier, expected):
    assert resolved_tier == expected
