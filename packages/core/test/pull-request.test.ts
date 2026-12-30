import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { PullRequestSize } from "../src/pull-request.ts";

describe("PullRequestSize", () => {
  const size = { additions: 412, deletions: 30, changedFiles: 7, head: "a".repeat(40) };

  it.effect("keeps every reported value, including zero counts", () =>
    Effect.gen(function* () {
      for (const reported of [size, { ...size, additions: 0, deletions: 0, changedFiles: 0 }]) {
        const decoded = yield* Schema.decodeEffect(PullRequestSize)(reported);
        const encoded = yield* Schema.encodeEffect(PullRequestSize)(decoded);
        assert.deepStrictEqual(encoded, reported);
      }
    }),
  );

  it.effect("rejects an impossible count, an invalid head commit, or an unknown key", () =>
    Effect.gen(function* () {
      for (const invalid of [
        { ...size, additions: -1 },
        { ...size, deletions: -1 },
        { ...size, changedFiles: -1 },
        { ...size, additions: 1.5 },
        { ...size, head: "main" },
        { ...size, additons: 500 },
      ]) {
        const error = yield* Effect.flip(Schema.decodeEffect(PullRequestSize)(invalid));
        assert.strictEqual(error._tag, "SchemaError");
      }
    }),
  );
});
