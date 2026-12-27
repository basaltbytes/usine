// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import type { AttemptId } from "@usine/core/attempt";
import { InstanceDirectory } from "@usine/core/instance";
import { ContainerImage, WorkerName } from "@usine/core/worker";
import { LoopEffects } from "@usine/engine/effects";
import { RunEngine } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import {
  Executor,
  type ExecutorError,
  ExecutorOperationError,
  fullPreflight,
  type PreflightReport,
} from "@usine/executor";
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Option, Schedule } from "effect";
import { TestClock } from "effect/testing";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { submission } from "./local-worker/support.ts";
import { testAppLayer } from "./support/github-app.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./support/instance-folder.ts";
import { catalogPools } from "./support/pools.ts";
import { alwaysHoldsLayer } from "./support/polling.ts";
import { schedulerTestLayer } from "./support/sources.ts";

const first = WorkerName.make("first");
const second = WorkerName.make("second");

/** Writes a `usine.yaml` that declares both Workers with these numbers of slots. */
const declareSlots = (root: InstanceDirectory, slots: Record<"first" | "second", number>) =>
  writeInstanceFiles(root, [
    [
      "usine.yaml",
      `version: 1
repos: []
workers:
  - { name: first, kind: local, max_concurrent_attempts: ${slots.first} }
  - { name: second, kind: local, max_concurrent_attempts: ${slots.second} }
`,
    ],
  ]);

/** Waits up to 20 seconds of real time, below the test timeout, until `until` accepts `state`. */
const eventually = <A, E, R>(state: Effect.Effect<A, E, R>, until: (state: A) => boolean) =>
  Effect.repeat(state, { until, schedule: Schedule.spaced("10 millis") }).pipe(
    Effect.timeout("20 seconds"),
    TestClock.withLive,
  );

/** Gives work that must not happen 50 ms of real time to happen. */
const settle = TestClock.withLive(Effect.sleep("50 millis"));

/** An instance folder without agents and loops. */
const instanceRoot = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const directory = yield* files.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-startup-engine-",
  });
  const root = InstanceDirectory.make(directory);
  for (const folder of ["agents", "loops"]) yield* files.makeDirectory(`${root}/${folder}`);
  return root;
});

/**
 * Starts the engine over the scheduler. Records its checks, recoveries, and preparations. The parent
 * tasks of the Attempts in `live` still run.
 */
const start = Effect.fn("test.start")(function* (
  root: InstanceDirectory,
  check: (worker: WorkerName) => Effect.Effect<PreflightReport, ExecutorError>,
  live: ReadonlySet<AttemptId> = new Set(),
) {
  const checked: Array<WorkerName> = [];
  const recovered: Array<AttemptId> = [];
  const prepared: Array<{ readonly attemptId: AttemptId; readonly worker: WorkerName }> = [];
  const executor = Layer.mock(Executor)({
    kind: "local",
    preflight: (worker) =>
      Effect.sync(() => checked.push(worker)).pipe(Effect.andThen(check(worker))),
    maxReattachMinutes: () => Effect.succeedNone,
    isLive: (attemptId) => Effect.succeed(live.has(attemptId)),
    outcome: () => Effect.succeedNone,
    recover: ({ attemptId }) =>
      Effect.sync(() => {
        recovered.push(attemptId);
        return "found" as const;
      }),
    cancel: () => Effect.void,
    sweep: Effect.void,
    prepare: ({ attemptId, worker }) =>
      Effect.sync(() => prepared.push({ attemptId, worker })).pipe(Effect.andThen(Effect.never)),
  });
  const { config } = yield* (yield* CurrentInstance).get;
  const context = yield* Layer.build(
    engineLayer(root).pipe(
      Layer.provideMerge(
        stepExecutorLayer(config, []).pipe(
          Layer.provide([schedulerTestLayer, executor, testAppLayer]),
        ),
      ),
      Layer.provide([catalogPools, alwaysHoldsLayer, LoopEffects.none]),
    ),
  );
  return {
    engine: Context.get(context, RunEngine),
    status: Context.get(context, WorkerStatus),
    checked,
    recovered,
    prepared,
  };
});

/** Runs an engine that starts an Attempt in each of `slots` slots, and stops it while they run. */
const leaveAttempts = Effect.fn("test.leaveAttempts")(function* (
  root: InstanceDirectory,
  slots: number,
) {
  const { engine, prepared } = yield* start(root, () => Effect.succeed(fullPreflight));
  for (let number = 1; number <= slots; number += 1) {
    yield* engine.submit(submission(number));
    yield* eventually(
      Effect.sync(() => prepared.length),
      (count) => count === number,
    );
  }
  const on = (name: WorkerName) =>
    prepared.flatMap(({ worker, attemptId }) => (worker === name ? [attemptId] : []));
  return { first: on(first), second: on(second) };
}, Effect.scoped);

it.effect(
  "gives a worker no attempt and recovers none there before its own check passes, whichever check ends first, and a save waits for every check",
  () =>
    Effect.gen(function* () {
      const root = yield* instanceRoot;
      yield* declareSlots(root, { first: 1, second: 1 });
      const left = yield* leaveAttempts(root, 2).pipe(
        Effect.provide(reloadableInstanceLayer(root)),
      );

      yield* declareSlots(root, { first: 1, second: 2 });
      yield* Effect.gen(function* () {
        const passes = {
          first: yield* Deferred.make<void>(),
          second: yield* Deferred.make<void>(),
        };
        const { engine, status, checked, recovered, prepared } = yield* start(root, (worker) =>
          Deferred.await(worker === first ? passes.first : passes.second).pipe(
            Effect.as(fullPreflight),
          ),
        );
        yield* engine.submit(submission(3));
        yield* eventually(status.queue, (queue) => queue.length === 1);
        yield* declareSlots(root, { first: 2, second: 2 });
        const saving = yield* (yield* CurrentInstance).reload.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        assert.deepStrictEqual(prepared, []);
        assert.deepStrictEqual(recovered, []);

        // The Worker that is declared last passes first.
        yield* Deferred.succeed(passes.second, undefined);
        yield* eventually(
          Effect.sync(() => prepared.length),
          (count) => count === 2,
        );
        yield* settle;
        assert.deepStrictEqual(
          prepared.map(({ worker }) => worker),
          [second, second],
          "the earlier Run of `second` and the new one",
        );
        assert.deepStrictEqual(recovered, left.second);
        const slots = yield* status.slots;
        assert.deepStrictEqual(slots, [
          { worker: first, capacity: 0, leased: 0 },
          { worker: second, capacity: 2, leased: 2 },
        ]);
        assert.sameMembers(checked, [first, second]);
        assert.isUndefined(saving.pollUnsafe());

        yield* Deferred.succeed(passes.first, undefined);
        yield* Fiber.join(saving).pipe(Effect.timeout("20 seconds"));
        yield* eventually(
          Effect.sync(() => prepared.length),
          (count) => count === 3,
        );
        assert.deepStrictEqual(recovered, [...left.second, ...left.first]);
        assert.strictEqual(prepared.at(-1)?.worker, first);
      }).pipe(Effect.scoped, Effect.provide(reloadableInstanceLayer(root)));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it.effect(
  "keeps the attempts of a worker that ran out of time until it answers, recovers the ended one after a failed check, and reattaches the live one only after a check passes",
  () =>
    Effect.gen(function* () {
      const root = yield* instanceRoot;
      yield* declareSlots(root, { first: 2, second: 1 });
      const left = yield* leaveAttempts(root, 3).pipe(
        Effect.provide(reloadableInstanceLayer(root)),
      );
      const [ended, live] = left.first;
      assert(ended !== undefined && live !== undefined);

      yield* Effect.gen(function* () {
        const pulled = yield* Deferred.make<void>();
        // The checks of `first`, in order: the startup check, its retry, the save's, and the pull.
        const checks: Array<Effect.Effect<PreflightReport, ExecutorError>> = [
          Effect.never,
          ExecutorOperationError.make({
            operation: "preflight",
            message: "Git is missing",
            cause: new Error("the check failed"),
          }),
          Effect.succeed({
            ...fullPreflight,
            deferred: Option.some("The attempt image is missing"),
            missingImage: Option.some(ContainerImage.make("ghcr.io/acme/worker:next")),
          }),
          Deferred.await(pulled).pipe(Effect.as(fullPreflight)),
        ];
        const { status, checked, recovered, prepared } = yield* start(
          root,
          (worker) =>
            worker === first
              ? (checks.shift() ?? Effect.die("unexpected check"))
              : Effect.succeed(fullPreflight),
          new Set([live]),
        );
        const onFirst = () => prepared.filter(({ worker }) => worker === first);
        const leasedOnFirst = Effect.map(
          status.slots,
          (slots) => slots.find(({ worker }) => worker === first)?.leased,
        );

        // `second` passes, and `first` runs out of time.
        yield* eventually(
          Effect.sync(() => prepared.length),
          (count) => count === 1,
        );
        yield* TestClock.adjust("1 minute");
        yield* eventually(status.unavailable, (workers) => workers.length === 1);
        yield* eventually(leasedOnFirst, (leased) => leased === 2);
        yield* settle;
        assert.deepStrictEqual(recovered, left.second);
        assert.deepStrictEqual(onFirst(), []);
        const kept = yield* leasedOnFirst;
        assert.strictEqual(kept, 2);

        // The retry answers and fails.
        yield* TestClock.adjust("1 minute");
        yield* eventually(leasedOnFirst, (leased) => leased === 1);
        yield* settle;
        assert.deepStrictEqual(recovered, [...left.second, ended]);
        assert.deepStrictEqual(onFirst(), []);

        // A save finds the attempt image missing, and a preflight pulls it.
        yield* declareSlots(root, { first: 3, second: 1 });
        yield* (yield* CurrentInstance).reload;
        yield* eventually(
          Effect.sync(() => checked.filter((worker) => worker === first).length),
          (count) => count === 4,
        );
        yield* settle;
        assert.deepStrictEqual(onFirst(), []);

        yield* Deferred.succeed(pulled, undefined);
        yield* eventually(
          Effect.sync(() => onFirst().length),
          (count) => count === 2,
        );
        assert.include(
          onFirst().map(({ attemptId }) => attemptId),
          live,
        );
        assert.deepStrictEqual(recovered, [...left.second, ended]);
      }).pipe(Effect.scoped, Effect.provide(reloadableInstanceLayer(root)));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it.effect(
  "tells the operator to restart usine when a check crashes on a worker with an active attempt, which a restart then reattaches",
  () =>
    Effect.gen(function* () {
      const root = yield* instanceRoot;
      yield* declareSlots(root, { first: 1, second: 1 });
      const left = yield* leaveAttempts(root, 2).pipe(
        Effect.provide(reloadableInstanceLayer(root)),
      );
      const live = new Set([...left.first, ...left.second]);

      yield* Effect.gen(function* () {
        const { status, prepared } = yield* start(
          root,
          (worker) =>
            worker === first
              ? Effect.die(new Error("a bug in the check"))
              : Effect.succeed(fullPreflight),
          live,
        );
        const [reconnecting] = yield* eventually(status.reconnecting, (runs) => runs.length === 1);
        assert(reconnecting !== undefined);
        assert.strictEqual(reconnecting.worker, first);
        assert.include(reconnecting.error, "restart usine if the worker still has active attempts");
        const [unavailable] = yield* status.unavailable;
        assert.deepStrictEqual(unavailable, { worker: first, message: reconnecting.error });
        const refused = yield* status.runPreflight(first).pipe(Effect.flip);
        assert.strictEqual(refused.reason, "attempt-running");
        assert.notInclude(
          prepared.map(({ worker }) => worker),
          first,
        );
      }).pipe(Effect.scoped, Effect.provide(reloadableInstanceLayer(root)));

      yield* Effect.gen(function* () {
        const { prepared } = yield* start(root, () => Effect.succeed(fullPreflight), live);
        yield* eventually(
          Effect.sync(() => prepared.length),
          (count) => count === 2,
        );
        assert.sameMembers(
          prepared.map(({ attemptId }) => attemptId),
          [...live],
        );
      }).pipe(Effect.scoped, Effect.provide(reloadableInstanceLayer(root)));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
