import pytest
from pytest_bdd import given


@pytest.fixture
def account_tier():
    return "nested"


@given("the scoped account tier is resolved", target_fixture="resolved_tier")
def step_resolve_nested_tier(account_tier):
    return account_tier
