Feature: pytest-bdd Outlines and Duplicate Names

  @duplicate_name @passing
  Scenario: Shared name
    Given a parse user "zoe" with balance 7
    Then the regex summary matches "zoe:7:0::root"

  @outline
  Scenario Outline: Multi-block pricing check with duplicate rows
    Given outline account "<label>" has quota <quota>
    Then outline quota <quota> is within limit <limit>

    @tier_a
    Examples: Standard tier
      | label          | quota | limit |
      | alice          | 10    | 20    |
      | alice          | 10    | 20    |
      | pro \| partner | 25    | 20    |

    @tier_b
    Examples: Enterprise tier
      | label | quota | limit |
      | corp  | 50    | 100   |
      | corp  | 50    | 100   |
