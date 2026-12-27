// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { AttemptId } from "@usine/core/attempt";
import { changeBusLayer } from "@usine/core/changes";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { StepExecutor } from "@usine/engine/step-executor";
import { Executor, ExecutorOperationError, fullPreflight } from "@usine/executor";
import { Context, Effect, Fiber, Layer, Option, Queue, Schema } from "effect";
import { TestClock } from "effect/testing";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";
import { testExecution } from "./support/execution.ts";
import { testAppLayer } from "./support/github-app.ts";
import { schedulerTestLayer } from "./support/sources.ts";

const local = WorkerName.make("local");
const spare = WorkerName.make("spare");
const noAnswer = "The check didn't answer within 60 seconds.";

const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: Effect.die("no windows"),
  checkoutAcquired: Effect.void,
};

/** How each check of a Worker ends; a Worker without an entry passes. */
type Checks = Map<WorkerName, "hangs" | "fails">;

/** Starts the scheduler on Workers `local` and `spare`, whose checks end as `checks` says then. */
const start = Effect.fn("test.start")(function* (checks: Checks) {
  const prepared = yield* Queue.unbounded<WorkerName>();
  const executor = Layer.mock(Executor)({
    kind: "local",
    preflight: (worker) => {
      const check = checks.get(worker);
      if (check === "hangs") return Effect.never;
      return check === undefined
        ? Effect.succeed(fullPreflight)
        : ExecutorOperationError.make({
            operation: "preflight",
            message: "The harness probe timed out",
            cause: new Error("timeout"),
          });
    },
    maxReattachMinutes: () => Effect.succeedSome(15),
    prepare: ({ worker }) => Queue.offer(prepared, worker).pipe(Effect.andThen(Effect.never)),
  });
  const config = yield* Schema.decodeEffect(UsineConfig)({
    version: 1,
    repos: [],
    workers: [
      { name: "local", kind: "local" },
      { name: "spare", kind: "local" },
    ],
  });
  const context = yield* Layer.build(
    stepExecutorLayer(config, []).pipe(
      Layer.provide([schedulerTestLayer, executor, fixedConfigLayer(config), testAppLayer]),
    ),
  );
  const steps = Context.get(context, StepExecutor);
  /** Reattaches an Attempt that runs on `worker`. */
  const reattach = (worker: WorkerName) =>
    steps
      .execute(
        testExecution({
          runId: RunId.make(`run-${worker}`),
          attemptId: AttemptId.make(`run-${worker}/execute/1`),
          worker,
          reattach: true,
        }),
        sink,
      )
      .pipe(Effect.forkScoped);
  return { status: Context.get(context, WorkerStatus), reattach, prepared };
});

describe("startup checks", () => {
  it.effect(
    "starts with every worker unavailable, and reattaches once a worker's retry passes",
    () =>
      Effect.gen(function* () {
        const checks: Checks = new Map([
          [local, "hangs"],
          [spare, "fails"],
        ]);
        const { status, reattach, prepared } = yield* start(checks);
        yield* reattach(local);
        yield* TestClock.adjust("1 minute");
        const failures = yield* status.startupFailures;
        assert.sameDeepMembers(
          [...failures],
          [
            { worker: local, message: noAnswer },
            { worker: spare, message: 'worker "spare": The harness probe timed out' },
          ],
        );
        const capacity = (yield* status.slots).map((slots) => slots.capacity);
        assert.deepStrictEqual(capacity, [0, 0]);
        const early = yield* Queue.size(prepared);
        assert.strictEqual(early, 0);

        checks.clear();
        yield* TestClock.adjust("1 minute");
        const reattached = yield* Queue.take(prepared);
        assert.strictEqual(reattached, local);
        yield* TestClock.adjust("1 minute");
        const unavailable = yield* status.unavailable;
        assert.deepStrictEqual(unavailable, []);
      }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
  );

  it.effect("reattaches within the first minute while the check of another worker hangs", () =>
    Effect.gen(function* () {
      const checks: Checks = new Map([[local, "hangs"]]);
      const { status, reattach, prepared } = yield* start(checks);
      yield* reattach(local);
      yield* reattach(spare);
      // The clock hasn't moved: the check of `local` still runs.
      const resumed = yield* Queue.take(prepared);
      assert.strictEqual(resumed, spare);
      yield* TestClock.adjust("59 seconds");
      const early = yield* status.unavailable;
      assert.deepStrictEqual(early, []);

      yield* TestClock.adjust("1 second");
      const unavailable = yield* status.unavailable;
      assert.deepStrictEqual(unavailable, [{ worker: local, message: noAnswer }]);
      const reconnecting = yield* status.reconnecting;
      assert.deepStrictEqual(reconnecting, [
        { runId: RunId.make("run-local"), worker: local, error: noAnswer },
      ]);
      const checked = (yield* status.preflights).find(({ worker }) => worker === local);
      const prerequisites = Option.getOrThrow(checked?.prerequisites ?? Option.none());
      assert(prerequisites._tag === "Failed");
      assert.strictEqual(prerequisites.message, noAnswer);

      checks.clear();
      yield* TestClock.adjust("1 minute");
      const reconnected = yield* Queue.take(prepared);
      assert.strictEqual(reconnected, local);
    }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
  );

  it.effect("ends an attempt whose worker doesn't answer within the reattachment limit", () =>
    Effect.gen(function* () {
      const { reattach, prepared } = yield* start(new Map([[local, "hangs"]]));
      const running = yield* reattach(local);
      yield* TestClock.adjust("14 minutes");
      assert.isUndefined(running.pollUnsafe());
      yield* TestClock.adjust("1 minute");
      const failure = yield* Fiber.join(running).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "InfraFailure");
      const started = yield* Queue.size(prepared);
      assert.strictEqual(started, 0);
    }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
  );
});
