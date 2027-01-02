// @module-tag timing
import { assert, it } from "@effect/vitest";
import type { AttemptId } from "@usine/core/attempt";
import type { AttemptFailure } from "@usine/core/attempt/failure";
import { BoundEffect, EffectName } from "@usine/core/effect";
import type { InstanceDirectory } from "@usine/core/instance";
import { LoopName, LoopOutcome } from "@usine/core/loop";
import { StepCompletion } from "@usine/core/step/result";
import { ReleaseVersion } from "@usine/core/upgrade";
import { WorkerName } from "@usine/core/worker";
import { Context, Deferred, Effect, Fiber, Layer, Option, Ref, Result } from "effect";
import { LoopEffects } from "../src/effects/effects.ts";
import { ReconcileInterval, RunEngine, Submission } from "../src/engine/engine.ts";
import { StepExecutor } from "../src/step-executor.ts";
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

const storedSuccess = Result.succeed(StepCompletion.fromResult(stepResult("stored by the parent")));

/**
 * Starts the engine again on `worker`, changed by `overrides`. Unless they say otherwise, no parent
 * task is live, and an Attempt that runs is a defect.
 */
const restart = Effect.fn("test.restart")(function* (
  directory: InstanceDirectory,
  worker: Layer.Layer<StepExecutor>,
  overrides: Partial<StepExecutor["Service"]>,
  effects?: Layer.Layer<LoopEffects>,
) {
  const base = yield* Layer.build(worker).pipe(Effect.map(Context.get(StepExecutor)));
  const executor = Layer.succeed(StepExecutor)({
    ...base,
    isLive: () => Effect.succeed(false),
    execute: () => Effect.die("the finished attempt must not run again"),
    ...overrides,
  });
  const services = yield* Layer.build(engineLayer(directory, executor, undefined, effects)).pipe(
    Effect.provideService(ReconcileInterval, "50 millis"),
  );
  return Context.get(services, RunEngine);
});

/** Returns a submission of `loop` that shares one Item with the other submissions of this function. */
const onSharedItem = (number: number, loop: string) =>
  Submission.make({
    ...submission({ number, item: "same-item" }),
    itemMode: Option.some("shared"),
    loop: LoopName.make(loop),
  });

/** Returns a `LoopEffects` whose Loops have one outcome with one effect, which runs `apply`. */
const outcomeEffect = (apply: Effect.Effect<void>) =>
  Layer.succeed(LoopEffects)({
    ...LoopEffects.empty,
    outcomes: () => Effect.succeedSome({ done: LoopOutcome.make({ when: "Done." }) }),
    declared: (_run, { moment }) =>
      Effect.succeedSome(
        moment === "outcome"
          ? [
              {
                bound: BoundEffect.make({
                  effect: EffectName.make("fixture.comment"),
                  target: Option.none(),
                  args: {},
                }),
                idempotent: true,
                refusal: Option.none(),
              },
            ]
          : [],
      ),
    apply: () => apply,
  });

/**
 * Returns the reads of an Attempt whose parent task is live until `stored` has its result. The first
 * read, which startup makes, doesn't find the task live, so startup keeps no slot for the Run to
 * reattach in, and the Run reserves one.
 */
const liveWithoutSlot = Effect.fn("test.liveWithoutSlot")(function* () {
  const stored = yield* Ref.make(Option.none<Result.Result<StepCompletion, AttemptFailure>>());
  const readAtStartup = yield* Ref.make(false);
  const isLive = Ref.getAndSet(readAtStartup, true).pipe(
    Effect.flatMap((byRun) =>
      byRun ? Effect.map(Ref.get(stored), Option.isNone) : Effect.succeed(false),
    ),
  );
  return { stored, isLive } as const;
});

// Catches a stored result that is recorded outside attempt admission: the process then stops in the
// middle of the outcome's effects.
it.live.each([
  { shutdown: "drain", stop: (engine: RunEngine["Service"]) => engine.drain },
  { shutdown: "handover", stop: (engine: RunEngine["Service"]) => engine.handover(Effect.void) },
] as const)("a $shutdown waits until a stored result is recorded with its effects", ({ stop }) =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [finished] = yield* stopDuringAttempts(directory, [submission({ number: 1 })]);
        assert(finished !== undefined);
        const applying = yield* Deferred.make<void>();
        const applied = yield* Deferred.make<void>();
        const { executor } = yield* slottedExecutor([]);
        const engine = yield* restart(
          directory,
          executor,
          { outcome: () => Effect.succeedSome(storedSuccess) },
          outcomeEffect(
            Deferred.succeed(applying, undefined).pipe(Effect.andThen(Deferred.await(applied))),
          ),
        );
        yield* Deferred.await(applying).pipe(Effect.timeout(progressTimeout));
        const stopping = yield* Effect.forkScoped(stop(engine), { startImmediately: true });
        yield* Effect.sleep("50 millis");
        assert.strictEqual(stopping.pollUnsafe(), undefined, "the stop waits for the effect");

        yield* Deferred.succeed(applied, undefined);
        yield* Fiber.join(stopping).pipe(Effect.timeout(progressTimeout));
        const { attempts, run } = yield* engine.inspect(finished.runId);
        assert.strictEqual(run.state._tag, "Succeeded", "the outcome is stored by then");
        assert.deepStrictEqual(
          attempts.map(({ id }) => id),
          [finished.id],
        );
      }),
    ),
  ),
);

// Catches a reattachment that trusts what the Run read before it waited for the slot: it then runs
// the finished Attempt again, or starts another one.
it.live("records the result that a live Attempt stores while its Run waits for a slot", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [open] = yield* stopDuringAttempts(directory, [submission({ number: 1 })]);
        assert(open !== undefined);
        const executions = yield* Ref.make(0);
        const reservedOn = yield* Ref.make<ReadonlyArray<Option.Option<WorkerName>>>([]);
        const { stored, isLive } = yield* liveWithoutSlot();
        const { executor } = yield* slottedExecutor([]);
        const engine = yield* restart(directory, executor, {
          isLive: () => isLive,
          outcome: () => Ref.get(stored),
          reserve: (_runId, _submission, worker) =>
            Ref.update(reservedOn, (workers) => [...workers, worker]).pipe(
              Effect.andThen(Ref.set(stored, Option.some(storedSuccess))),
              Effect.as({ worker: open.worker, kind: "local", release: Effect.void }),
            ),
          execute: () =>
            Ref.update(executions, (count) => count + 1).pipe(
              Effect.as(StepCompletion.fromResult(stepResult("ran again"))),
            ),
        });
        const recorded = yield* waitFor(
          engine,
          open.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        assert.deepStrictEqual(
          recorded.attempts.map(({ id }) => id),
          [open.id],
        );
        const reservations = yield* Ref.get(reservedOn);
        assert.deepStrictEqual(reservations, [Option.some(open.worker)]);
        const executed = yield* Ref.get(executions);
        assert.strictEqual(executed, 0);
      }),
    ),
  ),
);

// Catches a stored result that closes its Run while the parent task of another Loop's Attempt on the
// same Item may still run.
it.live("records a stored result once a canceled Attempt on its Item is confirmed stopped", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [canceled, finished] = yield* stopDuringAttempts(directory, [
          onSharedItem(1, "fix"),
          onSharedItem(2, "review"),
        ]);
        assert(canceled !== undefined && finished !== undefined);
        yield* committedBeforeCrash(directory, (store) => store.cancel(canceled.runId));

        const reconciled = yield* Ref.make<ReadonlyArray<AttemptId>>([]);
        const worker = yield* slottedExecutor([]);
        yield* Ref.set(worker.unstoppable, true);
        const engine = yield* restart(directory, worker.executor, {
          outcome: (attemptId) =>
            Effect.succeed(attemptId === finished.id ? Option.some(storedSuccess) : Option.none()),
          recover: ({ attemptId }) =>
            Ref.update(reconciled, (ids) => [...ids, attemptId]).pipe(Effect.as("found" as const)),
        });

        // Each reconcile tries the stop again, then drives the Run with the stored result.
        const [, waiting] = yield* eventually(
          Effect.all([Ref.get(worker.stops), engine.inspect(finished.runId)]),
          ([stops, { run }]) => stops.length >= 4 || run.state._tag !== "Running",
        );
        assert.strictEqual(waiting.run.state._tag, "Running");
        assert.deepStrictEqual(
          waiting.attempts.map(({ outcome }) => outcome),
          [Option.none()],
        );

        yield* Ref.set(worker.unstoppable, false);
        const recorded = yield* waitFor(
          engine,
          finished.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        assert.deepStrictEqual(
          recorded.attempts.map(({ id }) => id),
          [finished.id],
        );
        const checkouts = yield* Ref.get(reconciled);
        assert.deepStrictEqual(checkouts, [finished.id, canceled.id]);
      }),
    ),
  ),
);

// Catches a result that arrives during the reservation and closes its Run while the parent task of
// another Loop's Attempt on the same Item may still run. The Run was live before the reservation, so
// it didn't check for pending stops then.
it.live("holds a result stored during the slot wait until a canceled Attempt is stopped", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [canceled, open] = yield* stopDuringAttempts(directory, [
          onSharedItem(1, "fix"),
          onSharedItem(2, "review"),
        ]);
        assert(canceled !== undefined && open !== undefined);
        const { stored, isLive } = yield* liveWithoutSlot();
        const reserving = yield* Deferred.make<void>();
        const granted = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const worker = yield* slottedExecutor([]);
        yield* Ref.set(worker.unstoppable, true);
        const engine = yield* restart(directory, worker.executor, {
          isLive: (attemptId) => (attemptId === open.id ? isLive : Ref.get(worker.unstoppable)),
          outcome: (attemptId) => (attemptId === open.id ? Ref.get(stored) : Effect.succeedNone),
          reserve: () =>
            Deferred.succeed(reserving, undefined).pipe(
              Effect.andThen(Deferred.await(granted)),
              Effect.as({
                worker: open.worker,
                kind: "local",
                release: Deferred.succeed(released, undefined),
              }),
            ),
          // The Attempt to cancel reattaches in the slot that startup kept for it.
          execute: () => Effect.never,
        });
        yield* Deferred.await(reserving).pipe(Effect.timeout(progressTimeout));
        const unconfirmed = yield* engine.cancel(canceled.runId).pipe(Effect.flip);
        assert.strictEqual(unconfirmed._tag, "AttemptCancellationError");

        yield* Ref.set(stored, Option.some(storedSuccess));
        yield* Deferred.succeed(granted, undefined);
        yield* Deferred.await(released).pipe(Effect.timeout(progressTimeout));
        const waiting = yield* engine.inspect(open.runId);
        assert.strictEqual(waiting.run.state._tag, "Running");
        assert.deepStrictEqual(
          waiting.attempts.map(({ outcome }) => outcome),
          [Option.none()],
        );

        yield* Ref.set(worker.unstoppable, false);
        const recorded = yield* waitFor(
          engine,
          open.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        assert.deepStrictEqual(
          recorded.attempts.map(({ id }) => id),
          [open.id],
        );
      }),
    ),
  ),
);

// Catches a new Attempt that starts after its slot wait while the parent task of another Loop's
// Attempt on the same Item may still run. The stop wasn't pending before the wait.
it.live("holds a new Attempt after its slot wait until a canceled Attempt is stopped", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const reserving = yield* Deferred.make<void>();
        const granted = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const worker = yield* slottedExecutor([
          Effect.never,
          Effect.succeed(stepResult("reviewed after the stop")),
        ]);
        const scripted = yield* Layer.build(worker.executor).pipe(
          Effect.map(Context.get(StepExecutor)),
        );
        const executor = Layer.succeed(StepExecutor)({
          ...scripted,
          reserve: (runId, pending, on) =>
            pending.loop === "review"
              ? Deferred.succeed(reserving, undefined).pipe(
                  Effect.andThen(Deferred.await(granted)),
                  Effect.as({
                    worker: WorkerName.make("local"),
                    kind: "local",
                    release: Deferred.succeed(released, undefined),
                  }),
                )
              : scripted.reserve(runId, pending, on),
        });
        const services = yield* Layer.build(engineLayer(directory, executor)).pipe(
          Effect.provideService(ReconcileInterval, "50 millis"),
        );
        const engine = Context.get(services, RunEngine);
        const fix = yield* engine.submit(onSharedItem(1, "fix"));
        assert(fix._tag === "Claimed");
        yield* waitFor(engine, fix.runId, ({ attempts }) => attempts.length === 1);
        const review = yield* engine.submit(onSharedItem(2, "review"));
        assert(review._tag === "Claimed");
        yield* Deferred.await(reserving).pipe(Effect.timeout(progressTimeout));
        yield* Ref.set(worker.unstoppable, true);
        const unconfirmed = yield* engine.cancel(fix.runId).pipe(Effect.flip);
        assert.strictEqual(unconfirmed._tag, "AttemptCancellationError");

        yield* Deferred.succeed(granted, undefined);
        yield* Deferred.await(released).pipe(Effect.timeout(progressTimeout));
        const waiting = yield* engine.inspect(review.runId);
        assert.strictEqual(waiting.run.state._tag, "Pending");
        assert.isEmpty(waiting.attempts);

        yield* Ref.set(worker.unstoppable, false);
        const reviewed = yield* waitFor(
          engine,
          review.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        assert.lengthOf(reviewed.attempts, 1);
      }),
    ),
  ),
);

// Catches a stored result that checks for pending stops only before it waits for admission. A pending
// upgrade closes admission, and another Loop's Attempt on the same Item can be canceled meanwhile.
it.live("holds a stored result that a canceled upgrade admits until an Attempt is stopped", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [canceled, done] = yield* stopDuringAttempts(directory, [
          onSharedItem(1, "fix"),
          onSharedItem(2, "review"),
        ]);
        assert(canceled !== undefined && done !== undefined);
        const reattached = yield* Deferred.make<void>();
        const readable = yield* Deferred.make<void>();
        const reads = yield* Ref.make(0);
        const applied = yield* Ref.make(0);
        const worker = yield* slottedExecutor([]);
        yield* Ref.set(worker.unstoppable, true);
        const engine = yield* restart(
          directory,
          worker.executor,
          {
            isLive: (attemptId) =>
              attemptId === done.id ? Effect.succeed(false) : Ref.get(worker.unstoppable),
            outcome: (attemptId) =>
              attemptId === done.id
                ? Ref.update(reads, (count) => count + 1).pipe(
                    Effect.andThen(Deferred.await(readable)),
                    Effect.as(Option.some(storedSuccess)),
                  )
                : Effect.succeedNone,
            // Only the Attempt to cancel reattaches.
            execute: () =>
              Deferred.succeed(reattached, undefined).pipe(Effect.andThen(Effect.never)),
          },
          outcomeEffect(Ref.update(applied, (count) => count + 1)),
        );
        yield* Deferred.await(reattached).pipe(Effect.timeout(progressTimeout));
        yield* engine.deferForUpgrade(ReleaseVersion.make("1.2.3"));
        yield* Deferred.succeed(readable, undefined);
        const deferred = yield* eventually(engine.upgradeDrain, (drain) =>
          Option.exists(drain, ({ runIds }) => runIds.includes(done.runId)),
        );
        assert(Option.exists(deferred, ({ runIds }) => runIds.includes(done.runId)));
        const unconfirmed = yield* engine.cancel(canceled.runId).pipe(Effect.flip);
        assert.strictEqual(unconfirmed._tag, "AttemptCancellationError");
        yield* engine.cancelUpgrade;

        // The Run reads its result again only after its admission ended without recording it.
        const [readCount, waiting] = yield* eventually(
          Effect.all([Ref.get(reads), engine.inspect(done.runId)]),
          ([count, { run }]) => count >= 2 || run.state._tag !== "Running",
        );
        assert.strictEqual(waiting.run.state._tag, "Running");
        assert.isAtLeast(readCount, 2);
        assert.deepStrictEqual(
          waiting.attempts.map(({ outcome }) => outcome),
          [Option.none()],
        );
        const effectsWhileHeld = yield* Ref.get(applied);
        assert.strictEqual(effectsWhileHeld, 0);

        yield* Ref.set(worker.unstoppable, false);
        const recorded = yield* waitFor(
          engine,
          done.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        assert.deepStrictEqual(
          recorded.attempts.map(({ id }) => id),
          [done.id],
        );
        const effects = yield* Ref.get(applied);
        assert.strictEqual(effects, 1);
      }),
    ),
  ),
);
