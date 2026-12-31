import { assert, it } from "@effect/vitest";
import { BoundEffect, EffectName, EffectRefusedError } from "@usine/core/effect";
import { LoopOutcome, OutcomeName } from "@usine/core/loop";
import { Effect, Layer, Option, Ref } from "effect";
import { EffectApplications, LoopEffects } from "../src/effects/effects.ts";
import { RunEngine } from "../src/engine/engine.ts";
import {
  type AttemptPlan,
  engineLayer,
  executorLayer,
  stepResult,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

const change = (text: string, refusal: Option.Option<string>) => ({
  bound: BoundEffect.make({
    effect: EffectName.make("fixture.post"),
    target: Option.none(),
    args: { text },
  }),
  idempotent: false,
  refusal,
});

// The refused effect had the key of its earlier success, so the pick skipped the refusal and
// closed the run without the effect that was still missing.
it.live("refuses a pick while an effect that it already applied can't bind", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const done = OutcomeName.make("done");
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        Effect.succeed(stepResult("[usine:outcome done]")),
      ]);
      let pluginLoaded = true;
      let labelsAccepted = false;
      const delivered: Array<unknown> = [];
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        outcomes: () => Effect.succeedSome({ done: LoopOutcome.make({ when: "Completed" }) }),
        declared: (_run, { moment }, deferred) =>
          Effect.succeedSome(
            moment === "outcome" && !deferred
              ? [
                  change("plugin", pluginLoaded ? Option.none() : Option.some("No plugin")),
                  change("label", Option.none()),
                ]
              : [],
          ),
        apply: ({ args }) =>
          Effect.suspend(() => {
            if (delivered.length === 1 && !labelsAccepted)
              return Effect.fail(EffectRefusedError.make({ message: "Label refused" }));
            delivered.push(args);
            return Effect.void;
          }),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const records = yield* EffectApplications;
        const accepted = yield* engine.submit(submission({ number: 1 }));
        assert(accepted._tag === "Claimed");
        const { runId } = accepted;
        const failed = yield* waitFor(engine, runId, ({ run }) => run.state._tag === "Failed");
        const [attempt] = failed.attempts;
        assert(attempt !== undefined);
        assert.deepStrictEqual(delivered, [{ text: "plugin" }]);
        const pick = engine.pickOutcome(runId, attempt.id, done, Option.none());

        pluginLoaded = false;
        labelsAccepted = true;
        const refused = yield* Effect.flip(pick);
        assert(refused._tag === "OutcomeLabelsRefusedError");
        assert.include(refused.message, "No plugin");
        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "Failed");
        assert.include(
          (yield* records.failed([attempt.id])).map(({ failure }) => failure),
          "No plugin",
        );
        assert.deepStrictEqual(delivered, [{ text: "plugin" }]);

        pluginLoaded = true;
        yield* pick;
        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "Succeeded");
        assert.deepStrictEqual(delivered, [{ text: "plugin" }, { text: "label" }]);
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
    }),
  ),
);
