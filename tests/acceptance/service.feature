Feature: Durable memories stay in their owner scope

  Scenario: A shared search phrase does not cross user or workspace boundaries
    Given my workspace has saved a memory
    And a different user and another workspace each save the same searchable phrase
    When each caller recalls that phrase
    Then each caller sees only their own memory
    And the other callers cannot open my memory

  Scenario: A saved receipt survives a service restart
    Given my workspace has saved a memory
    When the Memory service restarts
    And I submit the same create again
    Then I receive the original receipt
    And I can still read the same saved memory

  Scenario: A replay does not bring back a deleted memory
    Given my workspace has saved a memory
    And I have saved an edit and retained the previous version
    When I delete the memory
    And I submit the same create again
    Then I receive the original receipt
    And the deleted memory is unavailable to read or recall
    And its stored tombstone contains no memory content

  Scenario Outline: A guarded edit and a delete overlap
    Given a saved memory has a previous version
    When a guarded edit and a delete overlap with the <first> holding the record first
    Then the edit is <edit_result> and the delete succeeds
    And the deleted memory stays gone and its original receipt still replays

    Examples:
      | first  | edit_result |
      | edit   | saved       |
      | delete | unavailable |
