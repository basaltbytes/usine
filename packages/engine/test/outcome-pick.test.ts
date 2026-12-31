import { assert, it } from "@effect/vitest";
import { BoundEffect, EffectName, EffectRefusedError } from "@usine/core/effect";
import type { InstanceDirectory } from "@usine/core/instance";
import { LoopOutcome, OutcomeName } from "@usine/core/loop";
import { Context, Effect, Equal, Layer, Option, Ref } from "effect";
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

const done = OutcomeName.make("done");
const other = OutcomeName.make("other");
const plugin = { text: "plugin" };
const label = { text: "label" };

interface Refusals {
  /** The changes that usine can't prepare. */
  readonly unbound: ReadonlyArray<typeof plugin>;
  /** The changes whose delivery fails. */
  readonly refused: ReadonlyArray<typeof plugin>;
}

/** Starts a loop whose outcomes apply `plugin`, then `label`, with `initial` for the first tries. */
const startLoop = Effect.fn(function* (directory: InstanceDirectory, initial: Refusals) {
  let current = initial;
  const delivered: Array<unknown> = [];
  const report = Effect.succeed(stepResult("[usine:outcome done]"));
  const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([report, report]);
  const host = Layer.succeed(LoopEffects)({
    ...LoopEffects.empty,
    outcomes: () =>
      Effect.succeedSome({
        done: LoopOutcome.make({ when: "Completed" }),
        other: LoopOutcome.make({ when: "Not completed" }),
      }),
    declared: (_run, { moment }, deferred) =>
      Effect.sync(() =>
        Option.some(
          moment === "outcome" && !deferred
            ? [plugin, label].map((args) => ({
                bound: BoundEffect.make({
                  effect: EffectName.make("fixture.post"),
                  target: Option.none(),
                  args,
                }),
                idempotent: false,
                refusal: current.unbound.includes(args)
                  ? Option.some(`No ${args.text}`)
                  : Option.none(),
              }))
            : [],
        ),
      ),
    apply: ({ args }) =>
      Effect.suspend(() => {
        const refusal = current.refused.find((change) => Equal.equals(change, args));
        if (refusal !== undefined)
          return Effect.fail(EffectRefusedError.make({ message: `Refused ${refusal.text}` }));
        delivered.push(args);
        return Effect.void;
      }),
  });
  const services = yield* Layer.build(
    engineLayer(directory, executorLayer(plans), undefined, host),
  );
  const engine = Context.get(services, RunEngine);
  const records = Context.get(services, EffectApplications);
  /** Runs item `number` until its outcome is refused, and returns how to pick an outcome again. */
  const failedRun = Effect.fn(function* (number: number) {
    const accepted = yield* engine.submit(submission({ number }));
    assert(accepted._tag === "Claimed");
    const { runId } = accepted;
    const failed = yield* waitFor(engine, runId, ({ run }) => run.state._tag === "Failed");
    const [attempt] = failed.attempts;
    assert(attempt !== undefined);
    return {
      attemptId: attempt.id,
      pick: (refusals: Refusals, outcome = done) =>
        Effect.suspend(() => {
          current = refusals;
          return engine.pickOutcome(runId, attempt.id, outcome, Option.none());
        }),
      read: Effect.gen(function* () {
        const { run } = yield* engine.inspect(runId);
        const failures = yield* records.failed([attempt.id]);
        const history = yield* records.history([attempt.id]);
        return {
          state: run.state._tag,
          failures: failures.map(({ failure }) => failure),
          history: history.map(({ state }) => state),
        };
      }),
    };
  });
  return { delivered, failedRun, records };
});

// The refused effect had the key of its earlier success, so the pick skipped the refusal and
// closed the run without the effect that was still missing. Once recorded, the refusal stayed among
// the current failures after the effect could bind again, because the pick skipped that effect.
it.live("refuses a pick only while an effect that it already applied can't bind", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const { delivered, failedRun } = yield* startLoop(directory, {
        unbound: [],
        refused: [label],
      });
      const run = yield* failedRun(1);
      assert.deepStrictEqual(delivered, [plugin]);

      const refused = yield* Effect.flip(run.pick({ unbound: [plugin], refused: [] }));
      assert(refused._tag === "OutcomeLabelsRefusedError");
      assert.include(refused.message, "No plugin");
      const missing = yield* run.read;
      assert.strictEqual(missing.state, "Failed");
      assert.include(missing.failures, "No plugin");
      assert.deepStrictEqual(delivered, [plugin]);

      yield* Effect.flip(run.pick({ unbound: [], refused: [label] }));
      const restored = yield* run.read;
      assert.deepStrictEqual(restored.failures, ["Refused label"]);
      assert.deepStrictEqual(restored.history, ["applied", "failed", "unbound", "failed"]);

      yield* run.pick({ unbound: [], refused: [] });
      const picked = yield* run.read;
      assert.strictEqual(picked.state, "Succeeded");
      assert.deepStrictEqual(delivered, [plugin, label]);
    }).pipe(Effect.scoped),
  ),
);

// A pick that stops at one refusal applies nothing, so an effect that binds again gets no newer
// record of its own, and its old refusal stayed among the current failures.
it.live("reports only the refusal of the latest pick when no effect was applied before", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const { delivered, failedRun } = yield* startLoop(directory, {
        unbound: [plugin],
        refused: [],
      });
      const run = yield* failedRun(1);
      const first = yield* run.read;
      assert.deepStrictEqual(first.failures, ["No plugin"]);

      yield* Effect.flip(run.pick({ unbound: [label], refused: [] }));
      const second = yield* run.read;
      assert.deepStrictEqual(second.failures, ["No label"]);
      assert.deepStrictEqual(delivered, []);

      yield* Effect.flip(run.pick({ unbound: [], refused: [label] }));
      const third = yield* run.read;
      assert.deepStrictEqual(third.failures, ["Refused label"]);
      assert.deepStrictEqual(delivered, [plugin]);
    }).pipe(Effect.scoped),
  ),
);

// A newer record of another run or of another outcome says nothing about this refusal, which
// disappeared from the current failures.
it.live("keeps a refusal while another run or another outcome is refused later", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const { failedRun, records } = yield* startLoop(directory, {
        unbound: [plugin],
        refused: [],
      });
      const first = yield* failedRun(1);
      const second = yield* failedRun(2);
      const failures = yield* records.failed([first.attemptId, second.attemptId]);
      assert.deepStrictEqual(
        failures.map(({ attemptId, failure }) => [attemptId, failure]),
        [
          [first.attemptId, "No plugin"],
          [second.attemptId, "No plugin"],
        ],
      );

      yield* Effect.flip(first.pick({ unbound: [label], refused: [] }, other));
      const picked = yield* first.read;
      assert.deepStrictEqual(picked.failures, ["No plugin", "No label"]);
    }).pipe(Effect.scoped),
  ),
);
