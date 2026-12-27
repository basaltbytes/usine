import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { ApprovalDecision } from "../src/run/approval.ts";

describe("stored approval decisions", () => {
  it.effect("preserves the basis, the condition, and each label's account", () =>
    Effect.gen(function* () {
      const labels = [{ label: "ready-for-agent", actor: "octocat", actorType: "User" }];
      for (const stored of [
        {
          required: true,
          basis: "loop",
          condition: null,
          error: null,
          askLabel: null,
          labels: [],
        },
        {
          required: false,
          basis: "condition",
          condition: "label.actor.type != 'User'",
          error: null,
          askLabel: "ready-for-agent",
          labels,
        },
        {
          required: true,
          basis: "identity",
          condition: "label.actor.type != 'User'",
          error: null,
          askLabel: null,
          labels,
        },
        {
          required: true,
          basis: "condition-error",
          condition: "label.actor.kind",
          error: "unknown field `kind`",
          askLabel: null,
          labels: [{ label: "ready-for-agent", actor: null, actorType: null }],
        },
      ] as const) {
        const decision = yield* Schema.decodeUnknownEffect(ApprovalDecision)(stored);
        const encoded = yield* Schema.encodeEffect(ApprovalDecision)(decision);
        assert.deepStrictEqual(encoded, stored);
      }
    }),
  );

  it.effect("rejects a decision with an unknown basis or a label without its account", () =>
    Effect.gen(function* () {
      const decision = {
        required: true,
        basis: "loop",
        condition: null,
        error: null,
        askLabel: null,
        labels: [],
      };
      for (const invalid of [
        { ...decision, basis: "" },
        { ...decision, basis: "label" },
        { ...decision, labels: [{ label: "ready-for-agent" }] },
        { ...decision, labels: [{}] },
      ]) {
        const error = yield* Effect.flip(Schema.decodeUnknownEffect(ApprovalDecision)(invalid));
        assert.strictEqual(error._tag, "SchemaError");
      }
    }),
  );
});
