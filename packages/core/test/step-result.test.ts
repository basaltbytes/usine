import { assert, it } from "@effect/vitest";
import { DateTime } from "effect";
import { IssueNumber } from "../src/issue.ts";
import { Issue, openedIssues, PullRequest, StepResult } from "../src/step/result.ts";

const issue = (number: number) =>
  Issue.make({
    number: IssueNumber.make(number),
    url: new URL(`https://github.com/acme/demo/issues/${number}`),
    title: "Checkout fails",
    at: DateTime.makeUnsafe("2026-10-19T12:00:00Z"),
  });

it("lists every issue that the attempt opened and never its pull request, whose number would get the labels", () => {
  const result = StepResult.make({
    message: "Done.",
    facts: [
      issue(42),
      PullRequest.make({ number: 71, url: new URL("https://github.com/acme/demo/pull/71") }),
      issue(43),
    ],
  });
  assert.deepStrictEqual(openedIssues(result), [IssueNumber.make(42), IssueNumber.make(43)]);
});
