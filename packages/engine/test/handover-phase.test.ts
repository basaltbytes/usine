// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { InfraFailure } from "@usine/core/attempt/failure";
import type { InstanceDirectory } from "@usine/core/instance";
import type { RunId } from "@usine/core/run";
import { StepCompletion } from "@usine/core/step/result";
import { DateTime, Deferred, Effect, Fiber, Option } from "effect";
import type { RunEngine } from "../src/engine/engine.ts";
import type { AttemptPhase } from "../src/engine/phase.ts";
import type { ExecutionSink, StepExecution } from "../src/step-executor.ts";
import { polling, startEngine, stepResult, submission, waitFor, withInstance } from "./support.ts";

const result = stepResult("done");
const completion = StepCompletion.fromResult(result);

/** Appends an outbound envelope to the transcript of the Attempt, as its parent task sends it. */
const send = (
  { attempt }: StepExecution,
  io: ExecutionSink,
  sequence: number,
  payload: AttemptChannel.OutboundPayload,
) =>
  io.append(
    "outbound",
    AttemptChannel.OutboundEnvelope.make({
      version: AttemptChannel.PROTOCOL_VERSION,
      attemptId: attempt.id,
      sequence: AttemptChannel.Sequence.make(sequence),
      sentAt: DateTime.makeUnsafe("2026-08-24T12:00:00Z"),
      payload,
    }),
  );
const started = AttemptChannel.Started.make({});
const final = AttemptChannel.Final.make({ result });

/** Waits until the Attempt of the Run is in `phase`, and fails if it doesn't get there. */
const reaches = Effect.fn("test.reaches")(function* (
  engine: RunEngine["Service"],
  runId: RunId,
  phase: AttemptPhase,
) {
  const phases = yield* engine.attemptPhases.pipe(
    Effect.repeat({ schedule: polling, until: (current) => current.get(runId) === phase }),
  );
  assert.strictEqual(phases.get(runId), phase);
});

/** Asserts that a handover of `engine` lasts until `release` ends the Attempt's phase. */
const waitsUntil = Effect.fn("test.waitsUntil")(function* (
  engine: RunEngine["Service"],
  release: Effect.Effect<unknown>,
) {
  const handover = yield* Effect.forkScoped(engine.handover(Effect.void), {
    startImmediately: true,
  });
  yield* Effect.sleep("50 millis");
  assert.strictEqual(handover.pollUnsafe(), undefined, "the handover waits for the phase");
  yield* release;
  yield* Fiber.join(handover);
});

/** Starts the Run whose Attempt an engine then leaves open with `sent` in its transcript. */
const leftOpen = Effect.fn("test.leftOpen")(function* (
  directory: InstanceDirectory,
  sent: ReadonlyArray<AttemptChannel.OutboundPayload>,
) {
  const recorded = yield* Deferred.make<void>();
  const earlier = yield* startEngine(directory, (execution, io) =>
    Effect.forEach(sent, (payload, index) => send(execution, io, index + 1, payload)).pipe(
      Effect.andThen(Deferred.succeed(recorded, undefined)),
      Effect.andThen(Effect.never),
    ),
  );
  const accepted = yield* earlier.engine.submit(submission({ number: 40 }));
  assert(accepted._tag === "Claimed");
  yield* Deferred.await(recorded);
  yield* earlier.stop;
  return accepted.runId;
});

describe("a handover with one attempt", () => {
  it.live("waits while it prepares, and not for its agent", () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const prepared = yield* Deferred.make<void>();
          const { engine } = yield* startEngine(directory, (execution, io) =>
            Deferred.await(prepared).pipe(
              Effect.andThen(send(execution, io, 1, started)),
              Effect.andThen(Effect.never),
            ),
          );
          const accepted = yield* engine.submit(submission({ number: 41 }));
          assert(accepted._tag === "Claimed");
          yield* reaches(engine, accepted.runId, "preparing");
          yield* waitsUntil(engine, Deferred.succeed(prepared, undefined));
          const { attempts } = yield* engine.inspect(accepted.runId);
          assert.deepStrictEqual(
            attempts.map(({ outcome }) => Option.isNone(outcome)),
            [true],
          );
        }),
      ),
    ),
  );

  it.live("waits while its report is harvested", () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harvested = yield* Deferred.make<void>();
          const { engine } = yield* startEngine(directory, (execution, io) =>
            send(execution, io, 1, started).pipe(
              Effect.andThen(send(execution, io, 2, final)),
              Effect.andThen(Deferred.await(harvested)),
              Effect.as(completion),
            ),
          );
          const accepted = yield* engine.submit(submission({ number: 42 }));
          assert(accepted._tag === "Claimed");
          yield* reaches(engine, accepted.runId, "finishing");
          yield* waitsUntil(engine, Deferred.succeed(harvested, undefined));
          const { run } = yield* engine.inspect(accepted.runId);
          assert.strictEqual(run.state._tag, "Succeeded", "the outcome is stored by then");
        }),
      ),
    ),
  );

  it.live("waits while a report is harvested whose agent finished during the host's work", () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const finished = yield* Deferred.make<void>();
          const harvested = yield* Deferred.make<void>();
          const hostWork = yield* Deferred.make<void>();
          const { engine } = yield* startEngine(directory, (execution, io) =>
            send(execution, io, 1, started).pipe(
              Effect.andThen(Deferred.await(finished)),
              Effect.andThen(send(execution, io, 2, final)),
              Effect.andThen(Deferred.await(harvested)),
              Effect.as(completion),
            ),
          );
          const accepted = yield* engine.submit(submission({ number: 45 }));
          assert(accepted._tag === "Claimed");
          yield* reaches(engine, accepted.runId, "running");
          const handover = yield* Effect.forkScoped(engine.handover(Deferred.await(hostWork)), {
            startImmediately: true,
          });
          yield* Deferred.succeed(finished, undefined);
          yield* reaches(engine, accepted.runId, "finishing");
          yield* Deferred.succeed(hostWork, undefined);
          yield* Effect.sleep("50 millis");
          assert.strictEqual(
            handover.pollUnsafe(),
            undefined,
            "the handover waits for the harvest",
          );
          yield* Deferred.succeed(harvested, undefined);
          yield* Fiber.join(handover);
          const { run } = yield* engine.inspect(accepted.runId);
          assert.strictEqual(run.state._tag, "Succeeded");
        }),
      ),
    ),
  );

  it.live("waits while a failure without a last message is recorded", () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const stopped = yield* Deferred.make<void>();
          const { engine } = yield* startEngine(
            directory,
            (execution, io) =>
              send(execution, io, 1, started).pipe(
                Effect.andThen(InfraFailure.make({ message: "The Worker failed", cause: "test" })),
              ),
            { interrupt: Deferred.await(stopped) },
          );
          const accepted = yield* engine.submit(submission({ number: 43 }));
          assert(accepted._tag === "Claimed");
          yield* reaches(engine, accepted.runId, "finishing");
          yield* waitsUntil(engine, Deferred.succeed(stopped, undefined));
          const [attempt] = (yield* engine.inspect(accepted.runId)).attempts;
          assert(attempt !== undefined && Option.isSome(attempt.outcome));
          assert.strictEqual(attempt.outcome.value._tag, "Failed");
        }),
      ),
    ),
  );

  it.live("waits while it reattaches, and records the reattach with its checkout", () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runId = yield* leftOpen(directory, [started]);
          const acquired = yield* Deferred.make<void>();
          const { engine } = yield* startEngine(
            directory,
            (_, io) =>
              Deferred.await(acquired).pipe(
                Effect.andThen(io.checkoutAcquired),
                Effect.andThen(Effect.never),
              ),
            { live: true },
          );
          yield* reaches(engine, runId, "reattaching");
          const [reconnecting] = (yield* engine.inspect(runId)).attempts;
          assert(reconnecting !== undefined);
          assert(Option.isNone(reconnecting.reattachedAt), "this process has no checkout yet");
          yield* waitsUntil(engine, Deferred.succeed(acquired, undefined));
          assert.strictEqual((yield* engine.attemptPhases).get(runId), "running");
          yield* waitFor(engine, runId, ({ attempts }) =>
            attempts.some(({ reattachedAt }) => Option.isSome(reattachedAt)),
          );
        }),
      ),
    ),
  );

  it.live("waits while a restart harvests the report that the earlier process recorded", () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runId = yield* leftOpen(directory, [started, final]);
          const harvested = yield* Deferred.make<void>();
          const { engine } = yield* startEngine(
            directory,
            (_, io) =>
              io.checkoutAcquired.pipe(
                Effect.andThen(Deferred.await(harvested)),
                Effect.as(completion),
              ),
            { live: true },
          );
          yield* reaches(engine, runId, "finishing");
          yield* waitsUntil(engine, Deferred.succeed(harvested, undefined));
          const { attempts, run } = yield* engine.inspect(runId);
          assert.strictEqual(run.state._tag, "Succeeded");
          assert.strictEqual(attempts.length, 1);
        }),
      ),
    ),
  );

  it.live("waits for a reattached attempt whose transcript it can't read", () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runId = yield* leftOpen(directory, [started, final]);
          const reattach = yield* Deferred.make<void>();
          const harvested = yield* Deferred.make<void>();
          const { engine, sql } = yield* startEngine(
            directory,
            (_, io) =>
              Deferred.await(reattach).pipe(
                Effect.andThen(io.checkoutAcquired),
                Effect.andThen(Deferred.await(harvested)),
                Effect.as(completion),
              ),
            { live: true },
          );
          yield* reaches(engine, runId, "reattaching");
          yield* sql`ALTER TABLE usine_attempt_transcripts RENAME TO unreadable`;
          yield* Deferred.succeed(reattach, undefined);
          yield* reaches(engine, runId, "finishing");
          yield* sql`ALTER TABLE unreadable RENAME TO usine_attempt_transcripts`;
          yield* waitsUntil(engine, Deferred.succeed(harvested, undefined));
          const { run } = yield* engine.inspect(runId);
          assert.strictEqual(run.state._tag, "Succeeded", "the handover left the harvest its time");
        }),
      ),
    ),
  );
});

it.live("an attempt whose reattach fails reads no reattach time", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const runId = yield* leftOpen(directory, [started]);
        const { engine } = yield* startEngine(
          directory,
          ({ reattach }) =>
            reattach
              ? InfraFailure.make({ message: "The Worker can't be reached", cause: "test" })
              : Effect.never,
          { live: true },
        );
        const failed = yield* waitFor(engine, runId, ({ attempts }) =>
          attempts.some(({ outcome }) => Option.isSome(outcome)),
        );
        assert(failed.attempts[0] !== undefined);
        assert(Option.isNone(failed.attempts[0].reattachedAt));
      }),
    ),
  ),
);
