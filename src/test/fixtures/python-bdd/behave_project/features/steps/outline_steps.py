from behave import given, then, use_step_matcher

use_step_matcher("parse")


@given('outline account "{label}" has quota {quota:d}')
def step_outline_account(context, label, quota):
    context.outline_label = label
    context.outline_quota = quota


@then("outline quota {quota:d} is within limit {limit:d}")
def step_outline_limit(context, quota, limit):
    assert context.outline_quota == quota
    assert quota <= limit, f"Quota {quota} exceeds limit {limit} for {context.outline_label}"
