import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { ComputerId, ComputerName, HarnessReport } from "../src/computer.ts";

it.effect("refuses a computer ID or name that a member can't use, and says why", () =>
  Effect.gen(function* () {
    const computerId = Schema.decodeEffect(ComputerId);
    const longest = "a".repeat(100);
    const accepted = yield* computerId(longest);
    assert.strictEqual(accepted, longest);
    for (const id of ["", "-laptop", "../laptop", "laptop/..", `${longest}a`]) {
      const refused = yield* Effect.flip(computerId(id));
      assert.include(
        refused.message,
        "Expected a computer ID of letters, digits, hyphens, and underscores",
        id,
      );
    }
    const blank = yield* Effect.flip(Schema.decodeEffect(ComputerName)("  "));
    assert.include(blank.message, "Expected a non-blank computer name");
  }),
);

it.effect("keeps every field of the harness report that a computer sends", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(HarnessReport);
    const sent = {
      harness: "claude",
      found: true,
      version: "2.1.311",
      minimumVersion: "2.1.311",
      meetsMinimum: true,
      signedIn: true,
      signIn: "Claude Max",
      models: [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" }],
    };
    const report = yield* Schema.decodeEffect(codec)(sent);
    const encoded = yield* Schema.encodeEffect(codec)(report);
    assert.deepStrictEqual(encoded, sent);
  }),
);
