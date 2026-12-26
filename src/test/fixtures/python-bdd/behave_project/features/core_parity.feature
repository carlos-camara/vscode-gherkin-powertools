Feature: Behave Parity Core

  Background:
    Given the parity ledger is initialized

  @passing @parsers
  Scenario: Parser types parse, cfparse, and re all match deterministically
    Given a parse user "alice" with balance 42
    When items 10, 20, 30 are added using cfparse
    Then the regex summary matches "alice:42:3"

  @duplicate_name @passing
  Scenario: Shared name
    Given a parse user "bob" with balance 10
    Then the regex summary matches "bob:10:0"

  @failing
  Scenario: Deliberate assertion failure
    Given a parse user "carol" with balance 5
    Then the regex summary matches "carol:999:0"

  @skip
  Scenario: Explicitly skipped scenario
    Given a parse user "dave" with balance 1
    Then the regex summary matches "dave:1:0"

  @setup_fail
  Scenario: Setup hook failure
    Given a parse user "eve" with balance 1
    Then the regex summary matches "eve:1:0"

  @teardown_fail
  Scenario: Teardown hook failure
    Given a parse user "frank" with balance 1
    Then the regex summary matches "frank:1:0"
