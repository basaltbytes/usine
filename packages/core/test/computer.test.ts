import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { ComputerId, ComputerName, HarnessReport, RanOn } from "../src/computer.ts";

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

it.effect("refuses a report whose sign-in contradicts the rest of it", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeEffect(Schema.toCodecJson(HarnessReport));
    const missing = {
      harness: "claude",
      found: false,
      version: null,
      minimumVersion: "2.1.311",
      meetsMinimum: false,
      signedIn: false,
      signIn: null,
      models: [],
    };
    const accepted = yield* decode(missing);
    assert.isFalse(accepted.found);
    const contradictions = [
      { version: "2.1.311" },
      { meetsMinimum: true },
      { signedIn: true, signIn: "Claude Max" },
      { models: [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" }] },
    ];
    for (const contradiction of contradictions) {
      const refused = yield* Effect.flip(decode({ ...missing, ...contradiction }));
      assert.include(
        refused.message,
        "Expected no version, sign-in, or models for a harness that wasn't found",
      );
    }
    for (const signIn of [{ signedIn: true }, { signIn: "Claude Max" }]) {
      const refused = yield* Effect.flip(decode({ ...missing, found: true, ...signIn }));
      assert.include(
        refused.message,
        "Expected a sign-in label exactly when the harness is signed in",
      );
    }
  }),
);

it.effect("records a computer and a sign-in only for a turn that ran on a computer", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeEffect(Schema.toCodecJson(RanOn));
    const onInstance = { place: "instance", computer: null, member: "ada", signIn: null } as const;
    const onComputer = { ...onInstance, place: "computer", computer: "laptop" } as const;
    for (const valid of [onInstance, onComputer, { ...onComputer, signIn: "Claude Max" }]) {
      const ranOn = yield* decode(valid);
      assert.strictEqual(ranOn.place, valid.place);
    }
    const invalid = [
      { ...onInstance, computer: "laptop" },
      { ...onInstance, signIn: "Claude Max" },
      { ...onComputer, computer: null },
    ];
    for (const contradiction of invalid) {
      const refused = yield* Effect.flip(decode(contradiction));
      assert.include(
        refused.message,
        "Expected a computer's name on a computer, and no computer or sign-in elsewhere",
      );
    }
  }),
);
