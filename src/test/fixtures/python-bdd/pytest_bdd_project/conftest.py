import pytest


@pytest.fixture
def account_tier():
    return "root"


@pytest.fixture
def ledger():
    return {"user": "", "balance": 0, "items": 0, "literal": ""}


@pytest.fixture(params=["fast", "strict"])
def execution_mode(request):
    return request.param


@pytest.fixture
def broken_setup():
    raise RuntimeError("Deterministic pytest fixture setup failure")


@pytest.fixture
def broken_teardown():
    yield "ready"
    raise RuntimeError("Deterministic pytest fixture teardown failure")


@pytest.hookimpl(optionalhook=True)
def pytest_bdd_apply_tag(tag, function):
    if tag == "skip_case":
        pytest.mark.skip(reason="Marked with @skip_case in parity fixture")(function)
        getattr(pytest.mark, tag)(function)
        return True
    if tag == "xfail_expected":
        pytest.mark.xfail(reason="Deterministic expected failure")(function)
        getattr(pytest.mark, tag)(function)
        return True
    if tag == "xpass_nonstrict":
        pytest.mark.xfail(reason="Deterministic non-strict xpass", strict=False)(function)
        getattr(pytest.mark, tag)(function)
        return True
    if tag == "xpass_strict":
        pytest.mark.xfail(reason="Deterministic strict xpass", strict=True)(function)
        getattr(pytest.mark, tag)(function)
        return True
    if tag == "parametrized_fixture":
        pytest.mark.usefixtures("execution_mode")(function)
        getattr(pytest.mark, tag)(function)
        return True
    return None
