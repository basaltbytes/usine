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
  WorkerMachines,
} from "@usine/executor";
import { AppSlug, GitHubApiError } from "@usine/github/github-app";
import { AppWriter, GitHubIdentity } from "@usine/github/identity";
import { Clock, Context, DateTime, Duration, Effect, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";
import { testExecution } from "./support/execution.ts";
import { testWriterAccount } from "./support/github-app.ts";
import { schedulerTestLayer } from "./support/sources.ts";
import { startupChecked } from "./support/startup-checks.ts";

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
 * writer account with `status` after `seconds`, and an executor that reads `limit`, the reattachment
 * limit in minutes that its Attempts started with. Records when the account was read and what the
 * executor was given to prepare. An Attempt's machine is adopted after `adoptSeconds`.
 */
const start = (
  failures: number,
  status: number,
  limit: ReturnType<Executor["Service"]["maxReattachMinutes"]> = Effect.succeedNone,
  seconds = 0,
  adoptSeconds = 0,
) =>
  Effect.gen(function* () {
    const reads: Array<number> = [];
    const prepared: Array<Prepared> = [];
    const identity = Layer.mock(GitHubIdentity)({
      kind: "app",
      writer: Effect.gen(function* () {
        const at = yield* secondsNow;
        reads.push(at);
        yield* Effect.sleep(Duration.seconds(seconds));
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
      maxReattachMinutes: () => limit,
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
    const machines = yield* WorkerMachines.pipe(
      Effect.provide(
        Layer.mock(WorkerMachines)({
          provisions: () => Effect.succeed(true),
          adopt: () => Effect.succeedNone.pipe(Effect.delay(Duration.seconds(adoptSeconds))),
          machines: Effect.succeed([]),
          starts: Effect.succeed([]),
        }),
      ),
    );
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 1,
      repos: [{ name: "acme/demo" }],
      settings: { max_reattach_minutes: 1 },
      workers: [{ name: "local", kind: "local", max_concurrent_attempts: 1 }],
    });
    const context = yield* Layer.build(
      stepExecutorLayer(config, [], { machines }).pipe(
        Layer.provide([schedulerTestLayer, executor, fixedConfigLayer(config), identity]),
      ),
    ).pipe(Effect.flatMap(startupChecked));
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
      const { steps, slots, prepared } = yield* start(failures, 502, Effect.succeedSome(15));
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

it.effect.each([
  {
    case: "every read of the commit author fails",
    failures: Infinity,
    limit: Effect.succeedSome(1),
    readSeconds: 0,
    reads: [0, 1, 3, 7, 15, 31],
    endsAt: 60,
    message: "GitHub answered with status 502.",
  },
  {
    case: "the commit author is still read",
    failures: 0,
    limit: Effect.succeedSome(1),
    readSeconds: 75,
    reads: [0],
    endsAt: 60,
    message: "The limit settings.max_reattach_minutes (1) passed",
  },
  {
    case: "the machine is still adopted",
    failures: 0,
    limit: Effect.succeedSome(1),
    readSeconds: 0,
    adoptSeconds: 75,
    reads: [0],
    endsAt: 60,
    message: "The limit settings.max_reattach_minutes (1) passed",
  },
  {
    case: "the limit itself is still read",
    failures: 0,
    limit: Effect.succeedSome(1).pipe(Effect.delay("75 seconds")),
    readSeconds: 0,
    reads: [],
    endsAt: 75,
    message: "The limit settings.max_reattach_minutes (1) passed",
  },
])(
  "ends the Attempt without a preparation when its limit passes while $case",
  ({ failures, limit, readSeconds, adoptSeconds = 0, reads, endsAt, message }) =>
    Effect.gen(function* () {
      const started = yield* start(failures, 502, limit, readSeconds, adoptSeconds);
      const running = yield* started.steps
        .execute(testExecution({ runId, attemptId, worker, reattach: true }), sink)
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(endsAt * 1000 - 1));
      assert.isUndefined(running.pollUnsafe(), "it lasts until its limit");
      yield* TestClock.adjust("1 millis");
      const failure = yield* Fiber.join(running);
      assert.strictEqual(failure._tag, "InfraFailure");
      assert.include(failure.message, message);
      yield* TestClock.adjust("1 hour");
      assert.deepStrictEqual(started.reads, reads);
      assert.lengthOf(started.prepared, 0);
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
