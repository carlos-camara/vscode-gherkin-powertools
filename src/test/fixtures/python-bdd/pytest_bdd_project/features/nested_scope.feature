Feature: Nested conftest Scope Override

  @nested_scope @passing
  Scenario: Nested conftest overrides root account tier fixture
    Given the scoped account tier is resolved
    Then the resolved tier equals "nested"
