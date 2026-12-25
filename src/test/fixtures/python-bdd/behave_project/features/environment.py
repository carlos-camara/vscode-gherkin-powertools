def before_scenario(context, scenario):
    context.log = []
    context.values = {"user": "", "balance": 0, "items": 0}
    if "skip" in scenario.effective_tags:
        scenario.skip("Marked with @skip in parity fixture")
        return
    if "setup_fail" in scenario.effective_tags:
        raise RuntimeError("Deterministic Behave before_scenario setup failure")


def after_scenario(context, scenario):
    if "teardown_fail" in scenario.effective_tags:
        raise RuntimeError("Deterministic Behave after_scenario teardown failure")
