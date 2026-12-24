import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { CycleBudgetAsk, CycleLimit, CycleRefund, LoopCycleCount } from "../src/cycle-budget.ts";

describe("cycle budget boundaries", () => {
  it.effect("preserves the outcome, failed checks, or base commit in a stored refund", () =>
    Effect.gen(function* () {
      const base = "a".repeat(40);
      for (const stored of [
        { _tag: "OutcomeRefund", outcome: "head-moved" },
        { _tag: "BaseBranchFailsRefund", base, checks: ["test (web)", "lint"] },
        { _tag: "BaseMergeRefund", base },
      ] as const) {
        const refund = yield* Schema.decodeEffect(CycleRefund)(stored);
        const encoded = yield* Schema.encodeEffect(CycleRefund)(refund);
        assert.deepStrictEqual(encoded, stored);
      }
    }),
  );

  it.effect("rejects a stored refund with invalid or unknown fields", () =>
    Effect.gen(function* () {
      const base = "a".repeat(40);
      for (const invalid of [
        { _tag: "OutcomeRefund", outcome: "head-moved", base },
        { _tag: "BaseBranchFailsRefund", base, checks: [] },
        { _tag: "BaseBranchFailsRefund", base, checks: [""] },
        { _tag: "BaseBranchFailsRefund", base, checks: ["lint"], outcome: "head-moved" },
        { _tag: "BaseMergeRefund", base: "main" },
        { _tag: "BaseMergeRefund", base: "" },
        { _tag: "BaseMergeRefund" },
        { _tag: "BaseMergeRefund", base, checks: ["lint"] },
      ]) {
        const error = yield* Effect.flip(Schema.decodeUnknownEffect(CycleRefund)(invalid));
        assert.strictEqual(error._tag, "SchemaError");
      }
    }),
  );

  it.effect("rejects impossible counts and inconsistent or unknown Ask fields", () =>
    Effect.gen(function* () {
      const count = { loop: "review", admitted: 3, completed: 3 };
      const ask = {
        id: "ask-1",
        itemKey: "item-1",
        repository: "acme/demo",
        loop: "review",
        limit: 3,
        counts: [count],
      };
      const legacy = yield* Schema.decodeUnknownEffect(CycleBudgetAsk)(ask);
      assert.strictEqual(legacy.completedCycles, 3);
      assert.strictEqual(legacy.blockedLoop, "review");
      assert.deepStrictEqual(legacy.blocks, []);
      for (const invalid of [0, -1, 1.5])
        assert.strictEqual(
          (yield* Effect.flip(Schema.decodeEffect(CycleLimit)(invalid)))._tag,
          "SchemaError",
        );
      for (const invalid of [
        { ...count, completed: 4 },
        { ...count, extra: true },
      ]) {
        assert.strictEqual(
          (yield* Effect.flip(Schema.decodeEffect(LoopCycleCount)(invalid)))._tag,
          "SchemaError",
        );
      }
      for (const invalid of [
        { ...ask, counts: [] },
        { ...ask, counts: [count, count] },
        { ...ask, loop: "fix" },
        { ...ask, limit: 4 },
        {
          ...ask,
          blocks: [
            { loop: "fix", eventId: "event-1" },
            { loop: "fix", eventId: "event-2" },
          ],
        },
        { ...ask, blocks: [{ loop: "fix", eventId: 1 }] },
        { ...ask, extra: true },
      ]) {
        assert.strictEqual(
          (yield* Effect.flip(Schema.decodeUnknownEffect(CycleBudgetAsk)(invalid)))._tag,
          "SchemaError",
        );
      }
    }),
  );
});
