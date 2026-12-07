import { assert, describe, it } from "@effect/vitest";
import { GitHubTokenUnavailableError, isRefusal, TokenUnavailableReason } from "../src/error.ts";

describe("isRefusal", () => {
  it("treats a gh run that failed without a reason as transient, and other token errors as definite", () => {
    const refusals = TokenUnavailableReason.literals.map((reason) => [
      reason,
      isRefusal(GitHubTokenUnavailableError.make({ source: "gh", reason, message: "Unusable" })),
    ]);
    assert.deepStrictEqual(refusals, [
      ["gh-missing", true],
      ["gh-signed-out", true],
      ["gh-expired", true],
      ["gh-failed", false],
      ["empty", true],
      ["rejected", true],
      ["fine-grained", true],
      ["missing-repo-scope", true],
      ["account-changed", true],
    ]);
  });
});
