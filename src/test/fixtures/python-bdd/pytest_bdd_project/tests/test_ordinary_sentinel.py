import os


def test_ordinary_pytest_sentinel():
    """
    Ordinary non-BDD pytest test. Targeted pytest-bdd collection and execution
    must never silently include or run this sentinel.
    """
    sentinel_file = os.environ.get("GPT_ORDINARY_SENTINEL_FILE")
    if sentinel_file:
        with open(sentinel_file, "a", encoding="utf-8") as handle:
            handle.write("ORDINARY_SENTINEL_EXECUTED\n")
    assert True
