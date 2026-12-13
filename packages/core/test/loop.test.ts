import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import {
  DEFAULT_ITEM_MODE,
  ItemMode,
  LoopOutcome,
  LoopOutcomes,
  markedOutcome,
  OutcomeName,
  outcomeMarker,
} from "../src/loop.ts";

it("defaults loops to exclusive item access", () => {
  assert.strictEqual(ItemMode.make(DEFAULT_ITEM_MODE), "exclusive");
});

describe("markedOutcome", () => {
  it("reads the outcome name of a report that starts with the marker", () => {
    assert.deepStrictEqual(
      markedOutcome("[usine:outcome findings]\nPosted a review with two findings."),
      Option.some("findings"),
    );
    assert.deepStrictEqual(
      markedOutcome("  \n[usine:outcome  head-moved ] Moved."),
      Option.some("head-moved"),
    );
  });

  it("returns the name of an undeclared or empty outcome for the caller to reject", () => {
    assert.deepStrictEqual(markedOutcome("[usine:outcome approved]"), Option.some("approved"));
    assert.deepStrictEqual(markedOutcome("[usine:outcome]"), Option.some(""));
  });

  it("returns None for a report that doesn't start with the marker", () => {
    assert.deepStrictEqual(markedOutcome("Posted the review."), Option.none());
    assert.deepStrictEqual(markedOutcome("Done.\n[usine:outcome passed]"), Option.none());
    assert.deepStrictEqual(markedOutcome("[usine:outcomes passed]"), Option.none());
  });

  it("round-trips the marker that outcomeMarker writes", () => {
    const name = OutcomeName.make("head-moved");
    assert.deepStrictEqual(markedOutcome(`${outcomeMarker(name)}\nMoved.`), Option.some(name));
  });
});

describe("LoopOutcomes", () => {
  it.effect("keeps declaration order and defaults to charging without changing labels", () =>
    Effect.gen(function* () {
      const outcomes = yield* Schema.decodeEffect(LoopOutcomes)({
        passed: { when: "No blocking finding.", add: ["ready-to-merge"] },
        findings: { when: "At least one blocking finding." },
      });
      assert.deepStrictEqual(Object.keys(outcomes), ["passed", "findings"]);
      assert.isTrue(outcomes["findings"]?.charge);
      assert.isTrue(LoopOutcome.make({ when: "At least one blocking finding." }).charge);
      assert.deepStrictEqual(outcomes["findings"]?.add, []);
      assert.deepStrictEqual(outcomes["findings"]?.remove, []);
    }),
  );

  it.effect("rejects a name that isn't kebab-case and a blank when", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(LoopOutcomes);
      assert.isTrue(
        (yield* Effect.exit(decode({ Passed: { when: "Passed." } })))._tag === "Failure",
      );
      assert.isTrue((yield* Effect.exit(decode({ passed: { when: " " } })))._tag === "Failure");
    }),
  );
});
