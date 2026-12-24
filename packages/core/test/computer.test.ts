import { assert, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { ComputerId, ComputerName, HarnessReport, HarnessReports, RanOn } from "../src/computer.ts";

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
      problem: null,
      models: [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" }],
    };
    const report = yield* Schema.decodeEffect(codec)(sent);
    const encoded = yield* Schema.encodeEffect(codec)(report);
    assert.deepStrictEqual(encoded, sent);
  }),
);

it.effect("takes the largest report that a computer can send, and nothing larger", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeEffect(Schema.toCodecJson(HarnessReports));
    const models = (length: number) =>
      Array.from({ length }, () => ({ id: "m".repeat(200), label: "l".repeat(200) }));
    const largest = {
      harness: "claude",
      found: true,
      version: "9".repeat(100),
      minimumVersion: "2".repeat(100),
      meetsMinimum: true,
      signedIn: false,
      signIn: null,
      problem: "p".repeat(500),
      models: models(200),
    };
    const reports = yield* decode(Array.from({ length: 16 }, () => largest));
    assert.lengthOf(reports, 16);
    const larger = [
      { version: "9".repeat(101) },
      { minimumVersion: "2".repeat(101) },
      { problem: "p".repeat(501) },
      { models: models(201) },
      { models: [{ id: "m".repeat(201), label: "l" }] },
      { models: [{ id: "m", label: "l".repeat(201) }] },
    ];
    for (const change of larger) yield* Effect.flip(decode([{ ...largest, ...change }]));
    yield* Effect.flip(decode(Array.from({ length: 17 }, () => largest)));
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
      problem: null,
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
    const problem = "Sign in with a file.";
    const signedOut = yield* decode({ ...missing, found: true, problem });
    assert.deepStrictEqual(signedOut.problem, Option.some(problem));
    for (const usable of [{}, { found: true, signedIn: true, signIn: "Claude Max" }]) {
      const refused = yield* Effect.flip(decode({ ...missing, problem, ...usable }));
      assert.include(
        refused.message,
        "Expected a problem only for a harness that was found and isn't signed in",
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
