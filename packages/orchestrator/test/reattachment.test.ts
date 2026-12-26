// @module-tag timing
import { assert, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { AttemptId } from "@usine/core/attempt";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { StepExecutor } from "@usine/engine/step-executor";
import {
  type CheckoutRequest,
  Executor,
  ExecutorOperationError,
  fullPreflight,
  type ReattachmentRetry,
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

interface Prepared {
  readonly at: number;
  readonly request: CheckoutRequest;
  readonly retry: ReattachmentRetry | undefined;
}

/**
 * Starts the scheduler with one slot, over a GitHub that answers the first `failures` reads of the
 * writer account with `status`, and an executor whose Attempts started with a reattachment limit of
 * `limit` minutes. Records when the account was read and what the executor was given to prepare.
 */
const start = (failures: number, status: number, limit = Option.none<number>()) =>
  Effect.gen(function* () {
    const reads: Array<number> = [];
    const prepared: Array<Prepared> = [];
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
      maxReattachMinutes: () => Effect.succeed(limit),
      prepare: (request, retry) =>
        Effect.gen(function* () {
          const at = yield* secondsNow;
          prepared.push({ at, request, retry });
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
      settings: { max_reattach_minutes: 1 },
      workers: [{ name: "local", kind: "local", max_concurrent_attempts: 1 }],
    });
    const context = yield* Layer.build(
      stepExecutorLayer(config, []).pipe(
        Layer.provide([schedulerTestLayer, executor, fixedConfigLayer(config), identity]),
      ),
    );
    const { slots, reconnecting } = Context.get(context, WorkerStatus);
    return { reads, prepared, steps: Context.get(context, StepExecutor), slots, reconnecting };
  });

it.effect.each([
  { failures: 2, preparedAt: 3 },
  { failures: 33, preparedAt: 871 },
])(
  "reattaches in its slot once the commit author can be read after $failures failures, within the 15 minutes that the Attempt started with",
  ({ failures, preparedAt }) =>
    Effect.gen(function* () {
      const { steps, slots, prepared } = yield* start(failures, 502, Option.some(15));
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
      const [{ at, request, retry } = assert.fail("the Attempt was not prepared")] = prepared;
      assert.strictEqual(at, preparedAt);
      assert.strictEqual(request.worker, worker);
      assert.deepStrictEqual(request.commitAuthor, testWriterAccount);
      assert.deepStrictEqual(
        retry?.limit,
        Option.some({ minutes: 15, deadline: DateTime.makeUnsafe(900_000) }),
      );
    }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
);

it.effect("ends the Attempt when its limit passes before the commit author can be read", () =>
  Effect.gen(function* () {
    const { steps, prepared } = yield* start(Infinity, 502, Option.some(15));
    const running = yield* steps
      .execute(testExecution({ runId, attemptId, worker, reattach: true }), sink)
      .pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("15 minutes");
    const failure = yield* Fiber.join(running);
    assert.strictEqual(failure._tag, "InfraFailure");
    assert.include(failure.message, "GitHub answered with status 502.");
    assert.lengthOf(prepared, 0);
  }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
);

it.effect("without a limit, shows the last error on the Run for hours and until a cancel", () =>
  Effect.gen(function* () {
    const bus = yield* ChangeBus;
    const { steps, prepared, reconnecting } = yield* start(Infinity, 502);
    const execution = testExecution({ runId, attemptId, worker, reattach: true });
    const running = yield* steps.execute(execution, sink).pipe(Effect.forkChild);
    const runChanges = Effect.map(bus.open, ({ history }) =>
      history.filter(({ changes }) =>
        changes.some(({ target }) => target.kind === "run" && target.id === runId),
      ),
    );
    yield* TestClock.adjust("5 hours");
    assert.isUndefined(running.pollUnsafe(), "it still tries");
    const shown = yield* reconnecting;
    assert.deepStrictEqual(shown, [{ runId, worker, error: "GitHub answered with status 502." }]);
    const published = yield* runChanges;
    assert.lengthOf(published, 1, "the same error is published once");
    yield* Fiber.interrupt(running);
    const afterCancel = yield* reconnecting;
    assert.lengthOf(afterCancel, 0);
    const cleared = yield* runChanges;
    assert.lengthOf(cleared, 2);
    assert.lengthOf(prepared, 0);
  }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
);

it.effect("a new Attempt records the current limit for its own reattachments", () =>
  Effect.gen(function* () {
    const { steps, prepared } = yield* start(0, 502);
    yield* steps
      .execute(testExecution({ runId, attemptId, worker, reattach: false }), sink)
      .pipe(Effect.flip);
    assert.deepStrictEqual(
      prepared.map(({ request, retry }) => [request.maxReattachMinutes, retry]),
      [[Option.some(1), undefined]],
    );
  }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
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
  }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
);
