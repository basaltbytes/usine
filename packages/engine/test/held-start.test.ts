// @module-tag timing
import { assert, it } from "@effect/vitest";
import { Intervention, OperatorMessage, ParentTarget } from "@usine/core/attempt/channel";
import { WorkerName } from "@usine/core/worker";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Scope } from "effect";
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
        const earlierPlans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          Effect.never,
          Effect.never,
        ]);
        const earlierScope = yield* Scope.make();
        const earlierServices = yield* Scope.provide(
          Layer.build(engineLayer(directory, executorLayer(earlierPlans))),
          earlierScope,
        );
        const earlier = Context.get(earlierServices, RunEngine);
        const running = yield* earlier.submit(submission({ number: 30 }));
        assert(running._tag === "Claimed");
        const unwanted = yield* earlier.submit(submission({ number: 32, item: "unwanted" }));
        assert(unwanted._tag === "Claimed");
        for (const { runId } of [running, unwanted])
          yield* waitFor(earlier, runId, ({ attempts }) => attempts.length === 1);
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
        // The new Run's Attempt stays live until a member's message reaches the Worker.
        const answered = yield* Deferred.make<void>();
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
          intervene: (id, input) =>
            base
              .intervene(id, input)
              .pipe(touches("intervene"), Effect.andThen(Deferred.succeed(answered, undefined))),
          discard: (worker, attempts) => base.discard(worker, attempts).pipe(touches("discard")),
          execute: (execution, io) =>
            (execution.run.id === unwanted.runId
              ? Effect.never
              : execution.run.id === running.runId
                ? base.execute(execution, io)
                : Deferred.await(answered).pipe(Effect.andThen(base.execute(execution, io)))
            ).pipe(touches("execute")),
        });
        const release = yield* Deferred.make<void>();
        const context = yield* Layer.build(engineLayer(directory, watched)).pipe(
          Effect.provideService(RunEngineHold, Deferred.await(release)),
          Effect.provideService(ReconcileInterval, "5 millis"),
        );
        const engine = Context.get(context, RunEngine);
        const accepted = yield* engine.submit(submission({ number: 31, item: "new-item" }));
        assert(accepted._tag === "Claimed");
        const [open] = (yield* engine.inspect(running.runId)).attempts;
        assert(open !== undefined);
        const input = Intervention.make({
          operator: "Philippe",
          target: ParentTarget.make(),
          action: OperatorMessage.make({ message: "Continue" }),
        });
        const rejected = yield* Effect.flip(engine.intervene(running.runId, open.id, input));
        assert(rejected._tag === "RunInterventionRejectedError");
        assert.include(rejected.message, "hasn't reached this attempt yet");
        const cancel = yield* Effect.forkScoped(engine.cancel(unwanted.runId), {
          startImmediately: true,
        });
        const discard = yield* Effect.forkScoped(
          engine.discardLeftovers(WorkerName.make("retired")),
          { startImmediately: true },
        );
        // Long enough for a periodic reconcile, had one started.
        yield* Effect.sleep("50 millis");
        assert.strictEqual(cancel.pollUnsafe(), undefined, "a cancel waits for the release");
        assert.strictEqual(discard.pollUnsafe(), undefined, "a discard waits for the release");
        const unwantedRun = yield* engine.inspect(unwanted.runId);
        assert.strictEqual(unwantedRun.run.state._tag, "Running");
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
        yield* Fiber.join(cancel);
        const canceled = yield* engine.inspect(unwanted.runId);
        assert.strictEqual(canceled.run.state._tag, "Canceled");
        const discarded = yield* Fiber.join(discard);
        assert.strictEqual(discarded, 0);
        const afterRelease = yield* Ref.get(touched);
        assert.include(afterRelease, "discard");
        const [live] = (yield* waitFor(
          engine,
          accepted.runId,
          ({ attempts }) => attempts.length === 1,
        )).attempts;
        assert(live !== undefined);
        yield* engine.intervene(accepted.runId, live.id, input);
        yield* waitFor(engine, accepted.runId, ({ run }) => run.state._tag === "Succeeded");
      }),
    ),
  ),
);
