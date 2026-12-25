import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { BranchPattern, matchesBranchPattern, MergeRefusal, MethodChanged } from "../src/merge.ts";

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

describe("MergeRefusal", () => {
  it.effect("keeps the confirmed method and the current one when the method changed", () =>
    Effect.gen(function* () {
      const refusal = MethodChanged.make({ expected: "squash", actual: "rebase" });
      const encoded = yield* Schema.encodeEffect(MergeRefusal)(refusal);
      expect(encoded).toEqual({ _tag: "MethodChanged", expected: "squash", actual: "rebase" });
      const decoded = yield* Schema.decodeEffect(MergeRefusal)(encoded);
      expect(decoded).toEqual(refusal);
    }),
  );
});
