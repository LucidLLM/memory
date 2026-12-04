import { After, Given } from "@cucumber/cucumber";

Given("a pending definition", () => "pending");
Given("a definition with two matches", () => {});
Given(/^a definition with two matches$/, () => {});
Given("a passing definition", () => {});
After({ tags: "@skipped-hook" }, () => "skipped");
