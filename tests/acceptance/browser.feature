Feature: Restoring retained text requires an explicit Save

  Scenario: Reusing a previous version prepares a draft
    Given a saved memory has a retained previous version
    When I use the previous text in my draft from the keyboard
    Then the draft has focus and the saved memory is unchanged
    When I explicitly save the draft from the keyboard
    Then the saved memory contains the previous text
