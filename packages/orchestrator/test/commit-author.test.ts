// @module-tag timing
import { assert, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { AttemptId } from "@usine/core/attempt";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { StepExecutor } from "@usine/engine/step-executor";
import {
  type CheckoutRequest,
  Executor,
  ExecutorOperationError,
  fullPreflight,
} from "@usine/executor";
import { AppSlug, GitHubApiError } from "@usine/github/github-app";
import { AppWriter, GitHubIdentity } from "@usine/github/identity";
import { Clock, Context, DateTime, Effect, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";
import { testExecution } from "./support/execution.ts";
import { testWriterAccount } from "./support/github-app.ts";
import { schedulerTestLayer } from "./support/sources.ts";

const worker = WorkerName.make("local");
const runId = RunId.make("run-1");
const attemptId = AttemptId.make("run-1/execute/1");

const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: Effect.die("no windows"),
  checkoutAcquired: Effect.void,
};

const secondsNow = Effect.map(Clock.currentTimeMillis, (millis) => millis / 1000);

/**
 * Starts the scheduler with one slot, over a GitHub that answers the first `failures` reads of the
 * writer account with `status`. Records when it was read and what the executor was given to prepare.
 */
const start = (failures: number, status: number) =>
  Effect.gen(function* () {
    const reads: Array<number> = [];
    const prepared: Array<{ readonly at: number; readonly request: CheckoutRequest }> = [];
    const identity = Layer.mock(GitHubIdentity)({
      kind: "app",
      writer: Effect.gen(function* () {
        const at = yield* secondsNow;
        reads.push(at);
        if (reads.length > failures)
          return AppWriter.make({ slug: AppSlug.make("usine-test"), account: testWriterAccount });
        return yield* GitHubApiError.make({
          operation: "read-bot-account",
          status: Option.some(status),
          message: `GitHub answered with status ${status}.`,
        });
      }),
    });
    const executor = Layer.mock(Executor)({
      kind: "local",
      preflight: () => Effect.succeed(fullPreflight),
      prepare: (request) =>
        Effect.gen(function* () {
          const at = yield* secondsNow;
          prepared.push({ at, request });
          return yield* ExecutorOperationError.make({
            operation: "prepare",
            message: "The test stops at preparation",
            cause: new Error("stop"),
          });
        }),
    });
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 1,
      repos: [{ name: "acme/demo" }],
      workers: [{ name: "local", kind: "local", max_concurrent_attempts: 1 }],
    });
    const context = yield* Layer.build(
      stepExecutorLayer(config, []).pipe(
        Layer.provide([schedulerTestLayer, executor, fixedConfigLayer(config), identity]),
      ),
    );
    return {
      reads,
      prepared,
      steps: Context.get(context, StepExecutor),
      slots: Context.get(context, WorkerStatus).slots,
    };
  });

it.effect.each([
  { failures: 2, preparedAt: 3 },
  { failures: 33, preparedAt: 871 },
])(
  "reattaches in its slot once the commit author can be read after $failures failures, within the 15 minutes of the whole reattachment",
  ({ failures, preparedAt }) =>
    Effect.gen(function* () {
      const { steps, slots, prepared } = yield* start(failures, 502);
      yield* steps.occupy(worker, attemptId);
      const running = yield* steps
        .execute(testExecution({ runId, attemptId, worker, reattach: true }), sink)
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      assert.lengthOf(prepared, 0);
      const waiting = yield* slots;
      assert.deepStrictEqual(waiting, [{ worker, capacity: 1, leased: 1 }]);
      yield* TestClock.adjust("15 minutes");
      yield* Fiber.join(running);
      assert.lengthOf(prepared, 1);
      const [{ at, request } = assert.fail("the Attempt was not prepared")] = prepared;
      assert.strictEqual(at, preparedAt);
      assert.strictEqual(request.worker, worker);
      assert.deepStrictEqual(request.commitAuthor, testWriterAccount);
      assert.deepStrictEqual(request.reattachDeadline, Option.some(DateTime.makeUnsafe(900_000)));
    }).pipe(Effect.scoped),
);

it.effect.each([
  { read: "a refused read of a reattachment", status: 403, reattach: true, tag: "AgentFailure" },
  { read: "a failed read of a first start", status: 502, reattach: false, tag: "InfraFailure" },
])("fails the Attempt at once on $read", ({ status, reattach, tag }) =>
  Effect.gen(function* () {
    const { steps, reads, prepared } = yield* start(1, status);
    const failure = yield* steps
      .execute(testExecution({ runId, attemptId, worker, reattach }), sink)
      .pipe(Effect.flip);
    assert.strictEqual(failure._tag, tag);
    assert.lengthOf(reads, 1);
    assert.lengthOf(prepared, 0);
  }).pipe(Effect.scoped),
);
