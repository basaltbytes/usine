// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import type { AttemptId } from "@usine/core/attempt";
import { StepCompletion } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { Context, Deferred, Effect, Exit, Layer, Ref, Scope } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { StepExecutor, WorkerStartupChecks } from "../src/step-executor.ts";
import {
  engineLayer,
  eventually,
  stepResult,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

const silent = WorkerName.make("silent");
const answering = WorkerName.make("answering");

/**
 * Leases the Workers of `order` in turn, and records the reconciled Attempts, the sweeps, and the
 * slots occupied at startup.
 */
const twoWorkers = Effect.fn("test.twoWorkers")(function* (
  order: ReadonlyArray<WorkerName>,
  execute: StepExecutor["Service"]["execute"],
) {
  const reserved = yield* Ref.make(0);
  const recovered = yield* Ref.make<ReadonlyArray<AttemptId>>([]);
  const sweeps = yield* Ref.make(0);
  const occupied = yield* Ref.make<ReadonlyArray<WorkerName>>([]);
  const executor = Layer.succeed(StepExecutor)({
    workers: Effect.succeed([silent, answering]),
    isLive: () => Effect.succeed(false),
    outcome: () => Effect.succeedNone,
    recover: (attempt) =>
      Ref.update(recovered, (ids) => [...ids, attempt.attemptId]).pipe(Effect.as("found" as const)),
    intervene: () => Effect.void,
    interrupt: () => Effect.void,
    occupy: (worker) =>
      Ref.update(occupied, (workers) => [...workers, worker]).pipe(
        Effect.as({ worker, kind: "local" as const, release: Ref.set(occupied, []) }),
      ),
    sweep: Ref.update(sweeps, (count) => count + 1),
    discard: () => Effect.void,
    reserve: () =>
      Ref.getAndUpdate(reserved, (count) => count + 1).pipe(
        Effect.map((count) => ({
          worker: order[count] ?? answering,
          kind: "local" as const,
          release: Effect.void,
        })),
      ),
    execute,
  });
  return { executor, recovered, sweeps, occupied };
});

describe("startup recovery", () => {
  it.live("reconciles a Worker's Attempts without waiting for a Worker that doesn't answer", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const before = yield* twoWorkers([silent, answering], () => Effect.never);
        const firstScope = yield* Scope.make();
        const first = yield* engineLayer(directory, before.executor).pipe(
          Layer.build,
          Scope.provide(firstScope),
          Effect.map(Context.get(RunEngine)),
        );
        const start = Effect.fn("start")(function* (number: number) {
          const accepted = yield* first.submit(submission({ number, item: `item-${number}` }));
          assert(accepted._tag === "Claimed");
          const { attempts } = yield* waitFor(
            first,
            accepted.runId,
            ({ attempts }) => attempts.length === 1,
          );
          const [attempt] = attempts;
          assert(attempt !== undefined);
          return { runId: accepted.runId, attempt };
        });
        const onSilent = yield* start(1);
        const onAnswering = yield* start(2);
        assert.strictEqual(onSilent.attempt.worker, silent);
        assert.strictEqual(onAnswering.attempt.worker, answering);
        yield* Scope.close(firstScope, Exit.void);

        const checkEnded = yield* Deferred.make<boolean>();
        const answered = yield* Deferred.make<void>();
        const after = yield* twoWorkers([], () =>
          Effect.succeed(StepCompletion.fromResult(stepResult("after the restart"))),
        );
        const secondScope = yield* Scope.make();
        const second = yield* engineLayer(directory, after.executor).pipe(
          Layer.build,
          Scope.provide(secondScope),
          Effect.provideService(WorkerStartupChecks, {
            ended: (worker) =>
              worker === silent ? Deferred.await(checkEnded) : Effect.succeed(true),
            answered: () => Deferred.await(answered),
          }),
          Effect.map(Context.get(RunEngine)),
        );

        // The check of `silent` still runs.
        yield* waitFor(second, onAnswering.runId, ({ run }) => run.state._tag === "Succeeded");
        const recoveredOnAnswering = yield* Ref.get(after.recovered);
        assert.deepStrictEqual(recoveredOnAnswering, [onAnswering.attempt.id]);
        assert.lengthOf((yield* second.inspect(onSilent.runId)).attempts, 1);
        const earlySweeps = yield* Ref.get(after.sweeps);
        assert.strictEqual(earlySweeps, 0, "no sweep runs before every check ended");

        // The check runs out of time: a slot keeps the Attempt's machine from the sweep.
        yield* Deferred.succeed(checkEnded, false);
        yield* eventually(Ref.get(after.sweeps), (count) => count > 0);
        const kept = yield* Ref.get(after.occupied);
        assert.deepStrictEqual(kept, [silent]);
        assert.lengthOf((yield* second.inspect(onSilent.runId)).attempts, 1);

        // The Worker answers again.
        yield* Deferred.succeed(answered, undefined);
        const finished = yield* waitFor(
          second,
          onSilent.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        assert.lengthOf(finished.attempts, 2);
        const recoveredState = yield* Ref.get(after.recovered);
        assert.deepStrictEqual(recoveredState, [onAnswering.attempt.id, onSilent.attempt.id]);
        const keptAfterwards = yield* Ref.get(after.occupied);
        assert.deepStrictEqual(keptAfterwards, []);
        yield* Scope.close(secondScope, Exit.void);
      }),
    ),
  );
});
