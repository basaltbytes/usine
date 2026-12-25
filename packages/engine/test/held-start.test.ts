// @module-tag timing
import { assert, it } from "@effect/vitest";
import { Context, Deferred, Effect, Exit, Layer, Option, Ref, Scope } from "effect";
import { ReconcileInterval, RunEngine, RunEngineHold } from "../src/engine/engine.ts";
import { StepExecutor } from "../src/step-executor.ts";
import {
  type AttemptPlan,
  engineLayer,
  executorLayer,
  stepResult,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

it.live("touches no Attempt and no Worker until the host releases the start", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const earlierPlans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([Effect.never]);
        const earlierScope = yield* Scope.make();
        const earlierServices = yield* Scope.provide(
          Layer.build(engineLayer(directory, executorLayer(earlierPlans))),
          earlierScope,
        );
        const earlier = Context.get(earlierServices, RunEngine);
        const running = yield* earlier.submit(submission({ number: 30 }));
        assert(running._tag === "Claimed");
        yield* waitFor(earlier, running.runId, ({ attempts }) => attempts.length === 1);
        yield* Scope.close(earlierScope, Exit.void);
        const touched = yield* Ref.make<ReadonlyArray<string>>([]);
        const touches =
          (name: string) =>
          <A, E, R>(call: Effect.Effect<A, E, R>) =>
            Ref.update(touched, (seen) => [...seen, name]).pipe(Effect.andThen(call));
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          Effect.succeed(stepResult("resumed after the release")),
          Effect.succeed(stepResult("started after the release")),
        ]);
        const services = yield* plans.pipe(executorLayer, Layer.build);
        const base = Context.get(services, StepExecutor);
        const watched = Layer.succeed(StepExecutor)({
          ...base,
          isLive: (id) => base.isLive(id).pipe(touches("isLive")),
          outcome: (id) => base.outcome(id).pipe(touches("outcome")),
          recover: (attempt, record) => base.recover(attempt, record).pipe(touches("recover")),
          interrupt: (id, reason) => base.interrupt(id, reason).pipe(touches("interrupt")),
          occupy: (worker, id) => base.occupy(worker, id).pipe(touches("occupy")),
          reserve: (run, pending, worker) =>
            base.reserve(run, pending, worker).pipe(touches("reserve")),
          sweep: base.sweep.pipe(touches("sweep")),
          execute: (execution, io) => base.execute(execution, io).pipe(touches("execute")),
        });
        const release = yield* Deferred.make<void>();
        const context = yield* Layer.build(engineLayer(directory, watched)).pipe(
          Effect.provideService(RunEngineHold, Deferred.await(release)),
          Effect.provideService(ReconcileInterval, "5 millis"),
        );
        const engine = Context.get(context, RunEngine);
        const accepted = yield* engine.submit(submission({ number: 31, item: "new-item" }));
        assert(accepted._tag === "Claimed");
        // Long enough for a periodic reconcile, had one started.
        yield* Effect.sleep("50 millis");
        const beforeRelease = yield* Ref.get(touched);
        assert.deepStrictEqual(beforeRelease, []);
        const held = yield* engine.inspect(running.runId);
        assert.deepStrictEqual(
          held.attempts.map(({ outcome }) => Option.isNone(outcome)),
          [true],
          "the Attempt stays open, as the earlier process left it",
        );

        yield* Deferred.succeed(release, undefined);
        const resumed = yield* waitFor(
          engine,
          running.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        assert.strictEqual(resumed.attempts.length, 2);
        yield* waitFor(engine, accepted.runId, ({ run }) => run.state._tag === "Succeeded");
      }),
    ),
  ),
);
