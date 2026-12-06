import { describe, expect, it } from "@effect/vitest";
import { BranchPattern, matchesBranchPattern } from "../src/merge.ts";

describe("matchesBranchPattern", () => {
  it.each([
    { pattern: "changeset-release/*", branch: "changeset-release/main", matches: true },
    { pattern: "changeset-release/*", branch: "changeset-release/a/b", matches: false },
    { pattern: "changeset-release/**", branch: "changeset-release/a/b", matches: true },
    { pattern: "release", branch: "release", matches: true },
    { pattern: "release", branch: "release-1", matches: false },
    { pattern: "v1.*", branch: "v1x2", matches: false },
    { pattern: "v1.*", branch: "v1.2", matches: true },
  ])("matches $branch against $pattern: $matches", ({ pattern, branch, matches }) => {
    expect(matchesBranchPattern(BranchPattern.make(pattern), branch)).toBe(matches);
  });
});
