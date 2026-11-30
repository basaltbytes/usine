import { assert, describe, it } from "@effect/vitest";
import { Agent } from "@usine/core/agent";
import { BrainSpec, ModelId } from "@usine/core/agent/brain";
import { ConfigurationFailure } from "@usine/core/attempt/failure";
import { Deferred, Effect, Option, Ref } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { runIdFor, Submission } from "../src/engine/submission.ts";
import {
  type AttemptPlan,
  engineLayer,
  executorLayer,
  stepResult,
  submission,
  testAgent,
  waitFor,
  withInstance,
} from "./support.ts";

const unknownModel = ConfigurationFailure.make({
  agent: testAgent.name,
  harness: testAgent.brain.harness,
  model: testAgent.brain.model,
  message: `Claude has no model "${testAgent.brain.model}"`,
});

const correctedAgent = Agent.make({
  ...testAgent,
  brain: BrainSpec.make({ ...testAgent.brain, model: ModelId.make("claude-opus-4-6") }),
});

/** Returns whether no Run exists yet for the submission's Event. */
const hasNoRun = (engine: RunEngine["Service"], sighting: Submission) =>
  Effect.gen(function* () {
    const runId = yield* runIdFor(sighting);
    const missing = yield* Effect.flip(engine.inspect(runId));
    return missing._tag === "RunNotFoundError";
  });

describe("Runs that fail on their Agent's configuration", () => {
  it.live("fail after one Attempt and hold the Item's next Event until the Agent changes", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          unknownModel,
          Effect.succeed(stepResult("ran on the corrected model")),
        ]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* engine.submit(submission({ number: 1, item: "misconfigured" }));
          assert(first._tag === "Claimed");
          const failed = yield* waitFor(
            engine,
            first.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          assert.strictEqual(failed.attempts.length, 1);
          const outcome = failed.attempts[0]?.outcome;
          assert(outcome !== undefined && Option.isSome(outcome));
          assert(outcome.value._tag === "Failed");
          assert.deepStrictEqual(outcome.value.failure, unknownModel);

          // The Item changes, but the Agent definition doesn't.
          const changed = submission({ number: 2, item: "misconfigured" });
          for (let poll = 0; poll < 2; poll += 1) {
            const held = yield* engine.submit(changed);
            assert(held._tag === "Suppressed");
            assert.strictEqual(held.runId, first.runId);
          }
          const noRun = yield* hasNoRun(engine, changed);
          assert(noRun);

          // The operator corrects the Agent, and the next sighting of the same Item state opens.
          const corrected = Submission.make({ ...changed, agent: correctedAgent });
          const opened = yield* engine.submit(corrected);
          assert(opened._tag === "Claimed");
          const succeeded = yield* waitFor(
            engine,
            opened.runId,
            ({ run }) => run.state._tag === "Succeeded",
          );
          assert.deepStrictEqual(succeeded.agent, correctedAgent);
        }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans))));
      }),
    ),
  );

  it.live("does not open the Event that the Item queued while the failed Attempt ran", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const launching = yield* Deferred.make<void>();
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          Deferred.await(launching).pipe(Effect.andThen(unknownModel)),
        ]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* engine.submit(submission({ number: 3, item: "queued-behind" }));
          assert(first._tag === "Claimed");
          yield* waitFor(
            engine,
            first.runId,
            ({ run, attempts }) => run.state._tag === "Running" && attempts.length === 1,
          );
          const queued = submission({ number: 4, item: "queued-behind" });
          assert.strictEqual((yield* engine.submit(queued))._tag, "Queued");
          yield* Deferred.succeed(launching, undefined);
          yield* waitFor(engine, first.runId, ({ run }) => run.state._tag === "Failed");
          yield* engine.reconcile;
          const noQueuedRun = yield* hasNoRun(engine, queued);
          assert(noQueuedRun);
          assert.strictEqual((yield* engine.submit(queued))._tag, "Suppressed");
        }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans))));
      }),
    ),
  );

  it.live("opens a Run again once the operator resolves the failure", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          unknownModel,
          Effect.succeed(stepResult("ran after the resolution")),
        ]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* engine.submit(submission({ number: 5, item: "resolved" }));
          assert(first._tag === "Claimed");
          const failed = yield* waitFor(
            engine,
            first.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          const attempt = failed.attempts[0];
          assert(attempt !== undefined);
          yield* engine.resolveFailure(first.runId, attempt.id, Option.none());
          const opened = yield* engine.submit(submission({ number: 6, item: "resolved" }));
          assert(opened._tag === "Claimed");
          yield* waitFor(engine, opened.runId, ({ run }) => run.state._tag === "Succeeded");
        }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans))));
      }),
    ),
  );
});
