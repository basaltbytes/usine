// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import type { AttemptId } from "@usine/core/attempt";
import { InstanceDirectory } from "@usine/core/instance";
import { WorkerName } from "@usine/core/worker";
import { LoopEffects } from "@usine/engine/effects";
import { RunEngine } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { Executor, fullPreflight } from "@usine/executor";
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Schedule } from "effect";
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

/** Waits up to 20 seconds, below the test timeout, until `until` accepts `state`. */
const eventually = <A, E, R>(state: Effect.Effect<A, E, R>, until: (state: A) => boolean) =>
  Effect.repeat(state, { until, schedule: Schedule.spaced("10 millis") }).pipe(
    Effect.timeout("20 seconds"),
  );

/** Starts the engine over the scheduler. Records its checks, recoveries, and preparations. */
const start = Effect.fn("test.start")(function* (
  root: InstanceDirectory,
  check: (worker: WorkerName) => Effect.Effect<void>,
) {
  const checked: Array<WorkerName> = [];
  const recovered: Array<AttemptId> = [];
  const prepared: Array<{ readonly attemptId: AttemptId; readonly worker: WorkerName }> = [];
  const executor = Layer.mock(Executor)({
    kind: "local",
    preflight: (worker) =>
      Effect.sync(() => checked.push(worker)).pipe(
        Effect.andThen(check(worker)),
        Effect.as(fullPreflight),
      ),
    isLive: () => Effect.succeed(false),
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

/** Runs an engine that starts one Attempt on each Worker, and stops it while they run. */
const leaveAttempts = Effect.fn("test.leaveAttempts")(function* (root: InstanceDirectory) {
  const { engine, prepared } = yield* start(root, () => Effect.void);
  for (const number of [1, 2]) {
    yield* engine.submit(submission(number));
    yield* eventually(
      Effect.sync(() => prepared.length),
      (count) => count === number,
    );
  }
  return new Map(prepared.map(({ worker, attemptId }) => [worker, attemptId]));
}, Effect.scoped);

it.live(
  "gives a worker no attempt and recovers none there before its own check passes, whichever check ends first, and a save waits for every check",
  () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const directory = yield* files.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-startup-engine-",
      });
      const root = InstanceDirectory.make(directory);
      for (const folder of ["agents", "loops"]) yield* files.makeDirectory(`${root}/${folder}`);
      yield* declareSlots(root, { first: 1, second: 1 });
      const left = yield* leaveAttempts(root).pipe(Effect.provide(reloadableInstanceLayer(root)));
      assert.sameMembers([...left.keys()], [first, second]);

      yield* declareSlots(root, { first: 1, second: 2 });
      yield* Effect.gen(function* () {
        const passes = {
          first: yield* Deferred.make<void>(),
          second: yield* Deferred.make<void>(),
        };
        const { engine, status, checked, recovered, prepared } = yield* start(root, (worker) =>
          Deferred.await(worker === first ? passes.first : passes.second),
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
        yield* Effect.sleep("50 millis");
        assert.deepStrictEqual(
          prepared.map(({ worker }) => worker),
          [second, second],
          "the earlier Run of `second` and the new one",
        );
        assert.deepStrictEqual(recovered, [left.get(second)]);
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
        assert.deepStrictEqual(recovered, [left.get(second), left.get(first)]);
        assert.strictEqual(prepared.at(-1)?.worker, first);
      }).pipe(Effect.scoped, Effect.provide(reloadableInstanceLayer(root)));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
