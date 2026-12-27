// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import type { AttemptId } from "@usine/core/attempt";
import type { InstanceDirectory } from "@usine/core/instance";
import { StepCompletion } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Ref,
  Scope,
  TxRef,
} from "effect";
import { ReconcileInterval, RunEngine } from "../src/engine/engine.ts";
import { StepExecutor, WorkerStartupChecks } from "../src/step-executor.ts";
import { stopDuringAttempts } from "./stopped-runtimes.ts";
import {
  committedBeforeCrash,
  engineLayer,
  eventually,
  progressTimeout,
  slottedExecutor,
  stepResult,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

const silent = WorkerName.make("silent");
const answering = WorkerName.make("answering");

/**
 * Leases the Workers of `order` in turn, and records the reconciled and the stopped Attempts, the
 * sweeps, and the slots occupied at startup. `recovering` runs in each `recover` call.
 */
const twoWorkers = Effect.fn("test.twoWorkers")(function* (
  order: ReadonlyArray<WorkerName>,
  execute: StepExecutor["Service"]["execute"],
  recovering: (attemptId: AttemptId) => Effect.Effect<void> = () => Effect.void,
) {
  const reserved = yield* Ref.make(0);
  const recovered = yield* Ref.make<ReadonlyArray<AttemptId>>([]);
  const stopped = yield* Ref.make<ReadonlyArray<AttemptId>>([]);
  const sweeps = yield* Ref.make(0);
  const occupied = yield* Ref.make<ReadonlyArray<AttemptId>>([]);
  const executor = Layer.succeed(StepExecutor)({
    workers: Effect.succeed([silent, answering]),
    isLive: () => Effect.succeed(false),
    outcome: () => Effect.succeedNone,
    recover: ({ attemptId }) =>
      Ref.update(recovered, (ids) => [...ids, attemptId]).pipe(
        Effect.andThen(recovering(attemptId)),
        Effect.as("found" as const),
      ),
    intervene: () => Effect.void,
    interrupt: (attemptId) => Ref.update(stopped, (ids) => [...ids, attemptId]),
    occupy: (worker, attemptId) =>
      Ref.update(occupied, (ids) => [...ids, attemptId]).pipe(
        Effect.as({
          worker,
          kind: "local" as const,
          release: Ref.update(occupied, (ids) => ids.filter((id) => id !== attemptId)),
        }),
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
  return { executor, recovered, stopped, sweeps, occupied };
});

/**
 * Starts one Attempt on each Worker of `order`, on Items `item-1`, `item-2`, and so on, then stops the
 * engine while they run. The Events are numbered from `firstNumber`.
 */
const leaveAttempts = Effect.fn("test.leaveAttempts")(function* (
  directory: InstanceDirectory,
  order: ReadonlyArray<WorkerName>,
  firstNumber = 1,
) {
  const { executor } = yield* twoWorkers(order, () => Effect.never);
  const scope = yield* Scope.make();
  const engine = yield* engineLayer(directory, executor).pipe(
    Layer.build,
    Scope.provide(scope),
    Effect.map(Context.get(RunEngine)),
  );
  const left = yield* Effect.forEach(order, (worker, index) =>
    Effect.gen(function* () {
      const accepted = yield* engine.submit(
        submission({ number: firstNumber + index, item: `item-${index + 1}` }),
      );
      assert(accepted._tag === "Claimed");
      const { attempts } = yield* waitFor(
        engine,
        accepted.runId,
        ({ attempts }) => attempts.length === 1,
      );
      const [attempt] = attempts;
      assert(attempt !== undefined);
      assert.strictEqual(attempt.worker, worker);
      return { runId: accepted.runId, attempt };
    }),
  );
  yield* Scope.close(scope, Exit.void);
  return left;
});

/** Starts the engine again. `checks` are the startup checks of its Workers, which all answered by default. */
const restart = (
  directory: InstanceDirectory,
  executor: Layer.Layer<StepExecutor>,
  checks: (typeof WorkerStartupChecks)["Service"] = {
    ended: () => Effect.succeed(true),
    answered: () => Effect.void,
  },
) =>
  Layer.build(engineLayer(directory, executor)).pipe(
    Effect.provideService(ReconcileInterval, "10 millis"),
    Effect.provideService(WorkerStartupChecks, checks),
    Effect.map(Context.get(RunEngine)),
  );

const succeeds = () => Effect.succeed(StepCompletion.fromResult(stepResult("after the restart")));

describe("startup recovery", () => {
  it.live("reconciles a Worker's Attempts without waiting for a Worker that doesn't answer", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const [onSilent, onAnswering] = yield* leaveAttempts(directory, [silent, answering]);
        assert(onSilent !== undefined && onAnswering !== undefined);

        const checkEnded = yield* Deferred.make<boolean>();
        const answered = yield* Deferred.make<void>();
        const after = yield* twoWorkers([], succeeds);
        const engine = yield* restart(directory, after.executor, {
          ended: (worker) =>
            worker === silent ? Deferred.await(checkEnded) : Effect.succeed(true),
          answered: () => Deferred.await(answered),
        });

        // The check of `silent` still runs.
        yield* waitFor(engine, onAnswering.runId, ({ run }) => run.state._tag === "Succeeded");
        const recoveredOnAnswering = yield* Ref.get(after.recovered);
        assert.deepStrictEqual(recoveredOnAnswering, [onAnswering.attempt.id]);
        assert.lengthOf((yield* engine.inspect(onSilent.runId)).attempts, 1);
        const earlySweeps = yield* Ref.get(after.sweeps);
        assert.strictEqual(earlySweeps, 0, "no sweep runs before every check ended");

        // The check runs out of time: a slot keeps the Attempt's machine from the sweep, and
        // nothing reaches the Worker, across several reconciles.
        yield* Deferred.succeed(checkEnded, false);
        yield* eventually(Ref.get(after.sweeps), (count) => count >= 3);
        const kept = yield* Ref.get(after.occupied);
        assert.deepStrictEqual(kept, [onSilent.attempt.id]);
        const stoppedBefore = yield* Ref.get(after.stopped);
        assert.deepStrictEqual(stoppedBefore, []);
        const recoveredBefore = yield* Ref.get(after.recovered);
        assert.deepStrictEqual(recoveredBefore, [onAnswering.attempt.id]);
        assert.lengthOf((yield* engine.inspect(onSilent.runId)).attempts, 1);

        // The Worker answers again.
        yield* Deferred.succeed(answered, undefined);
        const finished = yield* waitFor(
          engine,
          onSilent.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        assert.lengthOf(finished.attempts, 2);
        const recoveredState = yield* Ref.get(after.recovered);
        assert.deepStrictEqual(recoveredState, [onAnswering.attempt.id, onSilent.attempt.id]);
        const keptAfterwards = yield* Ref.get(after.occupied);
        assert.deepStrictEqual(keptAfterwards, []);
      }).pipe(Effect.scoped),
    ),
  );

  it.live(
    "gives no Run the slot of a closed Attempt while its parent task may still run, and doesn't interrupt a sweep that still runs",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const [canceled] = yield* stopDuringAttempts(directory, [
            submission({ number: 1, item: "canceled" }),
          ]);
          assert(canceled !== undefined);
          // The process stopped after it stored the cancel and before it stopped the parent task.
          yield* committedBeforeCrash(directory, (store) => store.cancel(canceled.runId));

          const worker = yield* slottedExecutor([Effect.succeed(stepResult("after the stop"))]);
          yield* Ref.set(worker.unstoppable, true);
          const services = yield* Layer.build(worker.executor);
          const base = Context.get(services, StepExecutor);
          const stopEnds = yield* Deferred.make<void>();
          const reserving = yield* Deferred.make<void>();
          const sweeps = yield* Ref.make({ started: 0, interrupted: 0 });
          const engine = yield* restart(
            directory,
            Layer.succeed(StepExecutor)({
              ...base,
              interrupt: (attemptId, reason) =>
                Deferred.await(stopEnds).pipe(Effect.andThen(base.interrupt(attemptId, reason))),
              reserve: (runId, pending, on) =>
                Deferred.succeed(reserving, undefined).pipe(
                  Effect.andThen(base.reserve(runId, pending, on)),
                ),
              sweep: Ref.update(sweeps, (seen) => ({ ...seen, started: seen.started + 1 })).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Ref.update(sweeps, (seen) => ({ ...seen, interrupted: seen.interrupted + 1 })),
                ),
              ),
            }),
          );
          const waiting = yield* engine.submit(submission({ number: 2, item: "other" }));
          assert(waiting._tag === "Claimed");

          const waits = Effect.gen(function* () {
            const leased = yield* TxRef.get(worker.leased);
            assert.strictEqual(leased, 1, "one lease for the Worker's one slot");
            assert.lengthOf((yield* engine.inspect(waiting.runId)).attempts, 0);
          });
          // The stop of the old parent task hasn't ended.
          yield* Deferred.await(reserving).pipe(Effect.timeout(progressTimeout));
          yield* Effect.sleep("50 millis");
          yield* waits;

          // The stop isn't confirmed, and each reconcile tries it again.
          yield* Deferred.succeed(stopEnds, undefined);
          yield* eventually(Ref.get(worker.stops), (stops) => stops.length >= 4);
          yield* waits;
          const swept = yield* Ref.get(sweeps);
          assert.deepStrictEqual(swept, { started: 1, interrupted: 0 });

          yield* Ref.set(worker.unstoppable, false);
          yield* waitFor(engine, waiting.runId, ({ run }) => run.state._tag === "Succeeded");
          const leased = yield* eventually(TxRef.get(worker.leased), (count) => count === 0);
          assert.strictEqual(leased, 0);
        }).pipe(Effect.scoped),
      ),
  );

  it.live(
    "starts no Attempt on an Item and no sweep after a defect left the Item's Attempt unreconciled",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const [onSilent, onAnswering] = yield* leaveAttempts(directory, [silent, answering]);
          assert(onSilent !== undefined && onAnswering !== undefined);
          const bug = new Error("a bug in the recovery");
          const after = yield* twoWorkers([], succeeds, (attemptId) =>
            attemptId === onSilent.attempt.id ? Effect.die(bug) : Effect.void,
          );
          const engine = yield* restart(directory, after.executor);

          yield* waitFor(engine, onAnswering.runId, ({ run }) => run.state._tag === "Succeeded");
          const cancel = yield* engine
            .cancel(onSilent.runId)
            .pipe(Effect.timeout(progressTimeout), Effect.exit);
          assert(Exit.isFailure(cancel));
          assert.strictEqual(Cause.squash(cancel.cause), bug, "a cancel reports the defect");
          // Several reconciles, each of which would start the Attempt or the sweep.
          yield* Effect.sleep("100 millis");
          const { run, attempts } = yield* engine.inspect(onSilent.runId);
          assert.strictEqual(run.state._tag, "Running");
          assert.lengthOf(attempts, 1);
          const sweeps = yield* Ref.get(after.sweeps);
          assert.strictEqual(sweeps, 0);
        }).pipe(Effect.scoped),
      ),
  );

  it.live(
    "starts no sweep, and lets no cancel through, after a defect on a Worker that answered after the first sweep",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const left = yield* leaveAttempts(directory, [silent, silent]);
          const bug = new Error("a bug in the late recovery");
          const answered = yield* Deferred.make<void>();
          const after = yield* twoWorkers([], succeeds, () => Effect.die(bug));
          const engine = yield* restart(directory, after.executor, {
            ended: (worker) => Effect.succeed(worker !== silent),
            answered: () => Deferred.await(answered),
          });
          yield* eventually(Ref.get(after.sweeps), (count) => count >= 1);

          yield* Deferred.succeed(answered, undefined);
          yield* eventually(Ref.get(after.recovered), (ids) => ids.length === 1);
          yield* Effect.sleep("50 millis");
          const sweeps = yield* Ref.get(after.sweeps);
          // Several reconciles, each of which would start a sweep.
          yield* Effect.sleep("100 millis");
          const laterSweeps = yield* Ref.get(after.sweeps);
          assert.strictEqual(laterSweeps, sweeps);
          for (const { runId } of left) {
            const cancel = yield* engine
              .cancel(runId)
              .pipe(Effect.timeout(progressTimeout), Effect.exit);
            assert(Exit.isFailure(cancel));
            assert.strictEqual(Cause.squash(cancel.cause), bug, "a cancel reports the defect");
            const { run, attempts } = yield* engine.inspect(runId);
            assert.strictEqual(run.state._tag, "Running");
            assert.lengthOf(attempts, 1);
          }
          const occupied = yield* Ref.get(after.occupied);
          assert.sameMembers(
            [...occupied],
            left.map(({ attempt }) => attempt.id),
          );
        }).pipe(Effect.scoped),
      ),
  );

  it.live(
    "starts a new Run on an Item whose kept Attempt a cancel reconciled, while the Worker stays silent",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const [left] = yield* leaveAttempts(directory, [silent]);
          assert(left !== undefined);
          const after = yield* twoWorkers([], succeeds);
          const engine = yield* restart(directory, after.executor, {
            ended: (worker) => Effect.succeed(worker !== silent),
            answered: () => Effect.never,
          });
          yield* engine.cancel(left.runId).pipe(Effect.timeout(progressTimeout));
          const next = yield* engine.submit(submission({ number: 2, item: "item-1" }));
          assert(next._tag === "Claimed");
          yield* waitFor(engine, next.runId, ({ run }) => run.state._tag === "Succeeded");
          const recovered = yield* Ref.get(after.recovered);
          assert.deepStrictEqual(recovered, [left.attempt.id]);
        }).pipe(Effect.scoped),
      ),
  );

  it.live(
    "keeps a new Run waiting for another kept Attempt on its Item after a cancel reconciled one",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const [earlier] = yield* leaveAttempts(directory, [silent]);
          assert(earlier !== undefined);
          yield* committedBeforeCrash(directory, (store) => store.cancel(earlier.runId));
          const [open] = yield* leaveAttempts(directory, [silent], 2);
          assert(open !== undefined);
          const answered = yield* Deferred.make<void>();
          const after = yield* twoWorkers([], succeeds);
          const engine = yield* restart(directory, after.executor, {
            ended: (worker) => Effect.succeed(worker !== silent),
            answered: () => Deferred.await(answered),
          });
          yield* engine.cancel(open.runId).pipe(Effect.timeout(progressTimeout));
          const next = yield* engine.submit(submission({ number: 3, item: "item-1" }));
          assert(next._tag === "Claimed");
          // Several reconciles, each of which would start the Attempt.
          yield* Effect.sleep("100 millis");
          assert.lengthOf((yield* engine.inspect(next.runId)).attempts, 0);
          const recovered = yield* Ref.get(after.recovered);
          assert.deepStrictEqual(recovered, [open.attempt.id]);

          yield* Deferred.succeed(answered, undefined);
          yield* waitFor(engine, next.runId, ({ run }) => run.state._tag === "Succeeded");
          const recoveredAfterwards = yield* Ref.get(after.recovered);
          assert.deepStrictEqual(recoveredAfterwards, [open.attempt.id, earlier.attempt.id]);
        }).pipe(Effect.scoped),
      ),
  );

  it.live(
    "takes one slot for a closed Attempt whose parent task may still run on a Worker that ran out of time, and frees it",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const [canceled] = yield* stopDuringAttempts(directory, [submission({ number: 1 })]);
          assert(canceled !== undefined);
          // The process stopped after it stored the cancel and before it stopped the parent task.
          yield* committedBeforeCrash(directory, (store) => store.cancel(canceled.runId));

          const worker = yield* slottedExecutor([]);
          yield* Ref.set(worker.unstoppable, true);
          const services = yield* Layer.build(worker.executor);
          const answered = yield* Deferred.make<void>();
          const swept = yield* Deferred.make<void>();
          yield* restart(
            directory,
            Layer.succeed(StepExecutor)({
              ...Context.get(services, StepExecutor),
              sweep: Effect.asVoid(Deferred.succeed(swept, undefined)),
            }),
            {
              ended: () => Effect.succeed(false),
              answered: () => Deferred.await(answered),
            },
          );
          // The first sweep starts once the Attempt is kept.
          yield* Deferred.await(swept).pipe(Effect.timeout(progressTimeout));
          const leased = yield* TxRef.get(worker.leased);
          assert.strictEqual(leased, 1);

          yield* Ref.set(worker.unstoppable, false);
          yield* Deferred.succeed(answered, undefined);
          const left = yield* eventually(TxRef.get(worker.leased), (count) => count === 0);
          assert.strictEqual(left, 0);
        }).pipe(Effect.scoped),
      ),
  );

  it.live("lets a cancel wait only for the Attempts on its own Item", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const [onSilent, onAnswering] = yield* leaveAttempts(directory, [silent, answering]);
        assert(onSilent !== undefined && onAnswering !== undefined);
        const reconciling = yield* Deferred.make<void>();
        const reconciled = yield* Deferred.make<void>();
        const after = yield* twoWorkers(
          [],
          () => Effect.never,
          (attemptId) =>
            attemptId === onSilent.attempt.id
              ? Deferred.succeed(reconciling, undefined).pipe(
                  Effect.andThen(Deferred.await(reconciled)),
                )
              : Effect.void,
        );
        const engine = yield* restart(directory, after.executor);
        yield* Deferred.await(reconciling).pipe(Effect.timeout(progressTimeout));
        const same = yield* engine
          .cancel(onSilent.runId)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* engine.cancel(onAnswering.runId).pipe(Effect.timeout(progressTimeout));
        const other = yield* engine.inspect(onAnswering.runId);
        assert.strictEqual(other.run.state._tag, "Canceled");
        const before = yield* engine.inspect(onSilent.runId);
        assert.strictEqual(before.run.state._tag, "Running");
        assert.isUndefined(same.pollUnsafe());

        yield* Deferred.succeed(reconciled, undefined);
        yield* Fiber.join(same).pipe(Effect.timeout(progressTimeout));
        const canceled = yield* engine.inspect(onSilent.runId);
        assert.strictEqual(canceled.run.state._tag, "Canceled");
      }).pipe(Effect.scoped),
    ),
  );

  it.live(
    "reconciles each Attempt of a Worker that ran out of time once when its Run is canceled before or while the Worker's Attempts are reconciled",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const [early, late] = yield* leaveAttempts(directory, [silent, silent]);
          assert(early !== undefined && late !== undefined);
          const answered = yield* Deferred.make<void>();
          const reconciling = yield* Deferred.make<void>();
          const reconciled = yield* Deferred.make<void>();
          const after = yield* twoWorkers(
            [],
            () => Effect.never,
            (attemptId) =>
              attemptId === late.attempt.id
                ? Deferred.succeed(reconciling, undefined).pipe(
                    Effect.andThen(Deferred.await(reconciled)),
                  )
                : Effect.void,
          );
          const engine = yield* restart(directory, after.executor, {
            ended: (worker) => Effect.succeed(worker !== silent),
            answered: () => Deferred.await(answered),
          });
          yield* engine.cancel(early.runId).pipe(Effect.timeout(progressTimeout));
          const kept = yield* Ref.get(after.occupied);
          assert.deepStrictEqual(kept, [late.attempt.id], "the cancel frees the slot");

          yield* Deferred.succeed(answered, undefined);
          yield* Deferred.await(reconciling).pipe(Effect.timeout(progressTimeout));
          const cancel = yield* engine
            .cancel(late.runId)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* waitFor(engine, late.runId, ({ run }) => run.state._tag === "Canceled");
          // Until the cancel has tried its own stop, which comes before it reconciles the checkout.
          yield* eventually(
            Ref.get(after.stopped),
            (ids) => ids.filter((id) => id === late.attempt.id).length === 2,
          );
          yield* Deferred.succeed(reconciled, undefined);
          yield* Fiber.join(cancel).pipe(Effect.timeout(progressTimeout));
          const recovered = yield* Ref.get(after.recovered);
          assert.deepStrictEqual(recovered, [early.attempt.id, late.attempt.id]);
          const occupied = yield* Ref.get(after.occupied);
          assert.deepStrictEqual(occupied, []);
          const { attempts } = yield* engine.inspect(late.runId);
          assert.deepStrictEqual(
            attempts.map(({ outcome }) => Option.map(outcome, ({ _tag }) => _tag)),
            [Option.some("Canceled")],
          );
        }).pipe(Effect.scoped),
      ),
  );
});
