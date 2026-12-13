// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { Agent } from "@usine/core/agent";
import { BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AttemptContext } from "@usine/core/attempt";
import { ConfigurationFailure } from "@usine/core/attempt/failure";
import { LoopName } from "@usine/core/loop";
import { Run } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { Deferred, Effect, Option, Ref } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { holdsForConfiguration } from "../src/engine/lifecycle.ts";
import { RetryRequest } from "../src/engine/retry.ts";
import { runIdFor, Submission } from "../src/engine/submission.ts";
import { RunSnapshot } from "../src/run-reader/model.ts";
import { savedSettings, TriggerRecheck } from "../src/trigger-condition.ts";
import {
  type AttemptPlan,
  conditionLayer,
  engineLayer,
  executorLayer,
  polling,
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

/**
 * Returns a recheck that gives each queued Event the Agent definition that `loaded` holds, as the
 * orchestrator's recheck does with the roster. `outcome` is `Matches` when the recheck read the
 * Item, or `Undetermined` when it couldn't.
 */
const withLoadedAgent = (loaded: Ref.Ref<Agent>, outcome: "Matches" | "Undetermined" = "Matches") =>
  conditionLayer((queued) =>
    Ref.get(loaded).pipe(
      Effect.map((agent) =>
        TriggerRecheck[outcome]({ settings: { ...savedSettings(queued), agent } }),
      ),
    ),
  );

/** Returns the Run of the submission's Event once it opens. */
const openedRun = (engine: RunEngine["Service"], queued: Submission) =>
  Effect.gen(function* () {
    const runId = yield* runIdFor(queued);
    const opened = yield* Effect.option(engine.inspect(runId)).pipe(
      Effect.repeat({ until: Option.isSome, schedule: polling }),
    );
    if (Option.isSome(opened)) return opened.value;
    return yield* Effect.die(`No Run opened for Event ${queued.event.id}`);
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
          Effect.succeed(stepResult("ran after the newest Run succeeded")),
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

          // The newest Run succeeded, so the older failure holds no Event of the first Agent.
          const later = yield* engine.submit(submission({ number: 7, item: "misconfigured" }));
          assert(later._tag === "Claimed");
          yield* waitFor(engine, later.runId, ({ run }) => run.state._tag === "Succeeded");
        }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans))));
      }),
    ),
  );

  it.live("holds the queued writer after a configuration failure but admits a later reader", () =>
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
          const reader = Submission.make({
            ...submission({ number: 5, item: "queued-behind", approval: "required" }),
            loop: LoopName.make("reader"),
            itemMode: Option.some("shared"),
          });
          assert.strictEqual((yield* engine.submit(reader))._tag, "Claimed");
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

  it.live("ends the hold once the operator retries the Run, before its next Attempt starts", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([unknownModel]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* engine.submit(submission({ number: 8, item: "retried" }));
          assert(first._tag === "Claimed");
          const failed = yield* waitFor(
            engine,
            first.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          assert(holdsForConfiguration(failed, testAgent));
          // A retry reopens the Run, and its failed Attempt stays the last one until the next starts.
          const retried = RunSnapshot.make({
            ...failed,
            run: Run.make({ ...failed.run, state: RunState.Pending.make() }),
          });
          assert.isFalse(holdsForConfiguration(retried, testAgent));
        }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans))));
      }),
    ),
  );

  it.live.each(["Matches", "Undetermined"] as const)(
    "rechecks a held queued Event against the loaded Agent definition (recheck %s)",
    (outcome) =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const launching = yield* Deferred.make<void>();
          const loaded = yield* Ref.make<Agent>(testAgent);
          const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
            Deferred.await(launching).pipe(Effect.andThen(unknownModel)),
            Effect.succeed(stepResult("the queued Event ran with the corrected agent")),
          ]);
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const first = yield* engine.submit(submission({ number: 9, item: "edited" }));
            assert(first._tag === "Claimed");
            yield* waitFor(
              engine,
              first.runId,
              ({ run, attempts }) => run.state._tag === "Running" && attempts.length === 1,
            );
            const queued = submission({ number: 10, item: "edited" });
            assert.strictEqual((yield* engine.submit(queued))._tag, "Queued");
            yield* Deferred.succeed(launching, undefined);
            yield* waitFor(engine, first.runId, ({ run }) => run.state._tag === "Failed");
            yield* engine.reconcile;
            const heldBeforeTheEdit = yield* hasNoRun(engine, queued);
            assert(heldBeforeTheEdit);

            // The operator corrects the Agent; the Item doesn't change.
            yield* Ref.set(loaded, correctedAgent);
            yield* engine.reconcile;
            const opened = yield* openedRun(engine, queued);
            const succeeded = yield* waitFor(
              engine,
              opened.run.id,
              ({ run }) => run.state._tag === "Succeeded",
            );
            assert.deepStrictEqual(succeeded.agent, correctedAgent);
          }).pipe(
            Effect.provide(
              engineLayer(directory, executorLayer(plans), withLoadedAgent(loaded, outcome)),
            ),
          );
        }),
      ),
  );

  it.live(
    "opens the queued Event with the loaded Agent after a retry with the corrected Agent",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const launching = yield* Deferred.make<void>();
          const loaded = yield* Ref.make<Agent>(testAgent);
          const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
            Deferred.await(launching).pipe(Effect.andThen(unknownModel)),
            Effect.succeed(stepResult("retried with the corrected agent")),
            Effect.succeed(stepResult("the queued Event ran with the corrected agent")),
          ]);
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const first = yield* engine.submit(submission({ number: 11, item: "queued-retry" }));
            assert(first._tag === "Claimed");
            yield* waitFor(
              engine,
              first.runId,
              ({ run, attempts }) => run.state._tag === "Running" && attempts.length === 1,
            );
            const queued = submission({ number: 12, item: "queued-retry" });
            assert.strictEqual((yield* engine.submit(queued))._tag, "Queued");
            yield* Deferred.succeed(launching, undefined);
            const failed = yield* waitFor(
              engine,
              first.runId,
              ({ run }) => run.state._tag === "Failed",
            );

            // Retry with the current Agent, as the operator operation does.
            yield* Ref.set(loaded, correctedAgent);
            yield* engine.retry(
              first.runId,
              RetryRequest.make({
                requestedBy: Option.none(),
                amendment: Option.some(
                  AttemptContext.make({ task: failed.task, agent: correctedAgent }),
                ),
              }),
            );
            yield* waitFor(engine, first.runId, ({ run }) => run.state._tag === "Succeeded");
            const opened = yield* openedRun(engine, queued);
            const second = yield* waitFor(
              engine,
              opened.run.id,
              ({ run }) => run.state._tag === "Succeeded",
            );
            assert.deepStrictEqual(second.agent, correctedAgent);
          }).pipe(
            Effect.provide(engineLayer(directory, executorLayer(plans), withLoadedAgent(loaded))),
          );
        }),
      ),
  );
});
