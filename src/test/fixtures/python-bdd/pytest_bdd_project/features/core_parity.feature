Feature: pytest-bdd Parity Core

  Background:
    Given the parity ledger is initialized

  @passing @parsers
  Scenario: Literal braces, parse, cfparse, and re parsers all match deterministically
    Given a literal step with {raw_braces}
    And a parse user "alice" with balance 42
    When items 10, 20, 30 are added using cfparse
    Then the regex summary matches "alice:42:3:{raw_braces}:root"

  @duplicate_name @passing
  Scenario: Shared name
    Given a parse user "bob" with balance 10
    Then the regex summary matches "bob:10:0::root"

  @failing
  Scenario: Deliberate assertion failure
    Given a parse user "carol" with balance 5
    Then the regex summary matches "carol:999:0::root"

  @skip_case
  Scenario: Explicitly skipped scenario
    Given a parse user "dave" with balance 1
    Then the regex summary matches "dave:1:0::root"

  @xfail_expected
  Scenario: Expected failure via xfail marker
    Given a parse user "erin" with balance 1
    Then the regex summary matches "erin:999:0::root"

  @xpass_nonstrict
  Scenario: Unexpected pass with non-strict xfail
    Given a parse user "fay" with balance 2
    Then the regex summary matches "fay:2:0::root"

  @xpass_strict
  Scenario: Unexpected pass with strict xfail
    Given a parse user "gus" with balance 3
    Then the regex summary matches "gus:3:0::root"

  @setup_fail
  Scenario: Fixture setup failure
    Given a failing setup fixture is requested
    Then the regex summary matches "never:0:0::root"

  @teardown_fail
  Scenario: Fixture teardown failure
    Given a failing teardown fixture is requested
    Then the teardown body step succeeds

  @parametrized_fixture @passing
  Scenario: Scenario multiplied by parametrized fixture
    Given a parametrized execution mode is active
    Then the execution mode is non-empty
