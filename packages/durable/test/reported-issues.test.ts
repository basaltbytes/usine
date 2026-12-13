import { IssueNumber } from "@usine/core/item";
import { assert, it } from "@effect/vitest";
import { isAutoRetryableFailure } from "@usine/core/attempt/failure";
import { Option, Result } from "effect";
import { AttemptReport, harvestedResult } from "../src/attempt-runtime.ts";

const report = AttemptReport.make({ message: "[usine:issue 7]\n[usine:issue 9]" });

it("makes unreadable issues a non-retryable agent failure and warns about every number", () => {
  const completion = harvestedResult(report, {
    facts: [],
    unverifiedHandoff: Option.none(),
    unverifiedIssues: [{ number: IssueNumber.make(7), check: "ReadFailed" }],
  });
  assert(Result.isFailure(completion));
  assert.strictEqual(completion.failure._tag, "AgentFailure");
  assert.isFalse(isAutoRetryableFailure(completion.failure));
  assert.include(completion.failure.message, "#7, #9");
  assert.include(completion.failure.message, "a second time");
});

it("reports each failed check instead of completing the step", () => {
  const completion = harvestedResult(report, {
    facts: [],
    unverifiedHandoff: Option.none(),
    unverifiedIssues: [
      { number: IssueNumber.make(7), check: "OutsideWindows" },
      { number: IssueNumber.make(9), check: "OtherAuthor" },
    ],
  });
  assert(Result.isFailure(completion));
  assert.strictEqual(completion.failure._tag, "AgentFailure");
  assert.match(
    completion.failure.message,
    /#7.*creation time.*this run's attempts.*another run.*#9.*another GitHub account/u,
  );
});
