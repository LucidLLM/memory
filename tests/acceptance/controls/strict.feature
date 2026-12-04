Feature: The acceptance runner rejects incomplete steps

  @undefined
  Scenario: Undefined step
    Given a step with no definition

  @pending
  Scenario: Pending step
    Given a pending definition

  @ambiguous
  Scenario: Ambiguous step
    Given a definition with two matches

  @skipped-hook
  Scenario: Skipped fixture hook
    Given a passing definition

  @step-free
  Scenario: Step-free scenario
