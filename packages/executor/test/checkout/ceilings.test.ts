// @module-tag git
// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { SessionTokensUpdated, TokenCount } from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { type AttemptFailure, InfraFailure } from "@usine/core/attempt/failure";
import { AttemptRuntime } from "@usine/durable/attempt-runtime";
import {
  type StubParent,
  type StubParentContext,
  StubStorage,
  completes,
} from "@usine/durable/testing";
import { Deferred, type Duration, Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { CheckoutRequest } from "../../src/executor.ts";
import {
  ATTEMPT_ID,
  COMMIT_AUTHOR,
  type Stand,
  git,
  inProcess,
  originRef,
  reattaching,
  recordingSink,
  request,
  withStand,
  working,
  writeWork,
} from "./support.ts";

/** A sink whose transcript is the envelopes appended to it. */
const recording = (overrides: Partial<AttemptChannel.Sink> = {}) => {
  const transcript: Array<AttemptChannel.Envelope> = [];
  const { sink } = recordingSink({
    append: (_direction, envelope) => Effect.sync(() => void transcript.push(envelope)),
    transcript: Effect.sync(() => [...transcript]),
    ...overrides,
  });
  const steers = () =>
    transcript.flatMap((envelope) =>
      envelope._tag === "InboundEnvelope" && envelope.payload._tag === "Steer"
        ? [envelope.payload.message]
        : [],
    );
  return { sink, steers };
};

/**
 * Runs `checkout` in one orchestrator process whose parent runs `first` and then sends nothing,
 * and stops the process `after` the parent starts.
 */
const stopAfter = (
  stand: Stand,
  storage: StubStorage,
  checkout: CheckoutRequest,
  sink: AttemptChannel.Sink,
  after: Duration.Input,
  first: (context: StubParentContext) => Effect.Effect<void, AttemptFailure> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const quiet: StubParent = (context) =>
      first(context).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Effect.never),
      );
    yield* inProcess(stand, { parent: quiet, storage }, ({ lifecycle, placeFor }) =>
      Effect.gen(function* () {
        const prepared = yield* lifecycle.prepare(checkout, Effect.succeed(placeFor(checkout)));
        const launch = yield* prepared.launch(sink).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust(after);
        yield* Fiber.interrupt(launch);
      }),
    );
  });

/**
 * Returns a stub runtime whose `execute` completes `executing` when called and relays the channel
 * only after `attach` completes, like the durable runtime after reading storage.
 */
const attachingOn =
  (executing: Deferred.Deferred<void>, attach: Deferred.Deferred<void>) =>
  (stub: Layer.Layer<AttemptRuntime>) =>
    Layer.effect(
      AttemptRuntime,
      Effect.map(AttemptRuntime, (runtime) =>
        AttemptRuntime.of({
          ...runtime,
          execute: (request, io) =>
            Deferred.succeed(executing, undefined).pipe(
              Effect.andThen(Deferred.await(attach)),
              Effect.andThen(runtime.execute(request, io)),
            ),
        }),
      ),
    ).pipe(Layer.provide(stub));

/** Returns a stub runtime that fails to read the recorded unsupervised time. */
const unreadableTime = (stub: Layer.Layer<AttemptRuntime>) =>
  Layer.effect(
    AttemptRuntime,
    Effect.map(AttemptRuntime, (runtime) =>
      AttemptRuntime.of({
        ...runtime,
        unsupervised: () =>
          InfraFailure.make({ message: "Read failed", cause: "storage unavailable" }),
      }),
    ),
  ).pipe(Layer.provide(stub));

/** Returns a parent context's emit of a token update to `total` tokens. */
const tokensUsed =
  (total: number) =>
  ({ emit, session }: StubParentContext) =>
    emit(
      AttemptChannel.SessionEvent.make({
        event: SessionTokensUpdated.make({ session, totalTokens: TokenCount.make(total) }),
      }),
    );

describe("checkout lifecycle", () => {
  describe("ceilings across a restart", () => {
    it.effect(
      "resumes a reattached Attempt's wall clock from the time it ran before each restart and stops its parent task when it trips",
      () =>
        withStand((stand) =>
          Effect.gen(function* () {
            const storage = new StubStorage();
            const minute = CheckoutRequest.make({ ...request, maxAttemptMinutes: Option.some(1) });
            const reattach = reattaching(minute);
            const { sink, steers } = recording();
            // The parent is silent for 30 of its 60 seconds, then the process stops.
            yield* stopAfter(stand, storage, minute, sink, "30 seconds");
            yield* TestClock.adjust("10 minutes");
            // After reattachment, the parent runs 12 more seconds, then the process stops again.
            yield* stopAfter(stand, storage, reattach, sink, "12 seconds");
            yield* TestClock.adjust("10 minutes");
            const started = yield* Deferred.make<void>();
            yield* inProcess(
              stand,
              { parent: working(started), storage },
              ({ lifecycle, placeFor }) =>
                Effect.gen(function* () {
                  const prepared = yield* lifecycle.prepare(
                    reattach,
                    Effect.succeed(placeFor(reattach)),
                  );
                  const launch = yield* prepared.launch(sink).pipe(Effect.forkChild);
                  // Waits for the parent, so that virtual time passes only after the launch's git commands finish.
                  yield* Deferred.await(started);
                  // Advances one second at a time so the guard sets its next timer after the warning.
                  for (let second = 0; second < 17; second += 1)
                    yield* TestClock.adjust("1 second");
                  assert.strictEqual(launch.pollUnsafe(), undefined);
                  // The launch ends only after the salvage's git commands, so the task's state shows the trip.
                  assert.strictEqual(storage.tasks.get(ATTEMPT_ID)?.state._tag, "live");
                  yield* TestClock.adjust("1 second");
                  const failure = yield* Fiber.join(launch).pipe(Effect.flip);
                  assert(failure._tag === "RunawayFailure");
                  assert.strictEqual(failure.ceiling, "wall-clock");
                  assert.strictEqual(storage.tasks.get(ATTEMPT_ID)?.state._tag, "canceled");
                }),
            );
            assert.deepStrictEqual(steers(), [
              "0.8 of 1 minutes used by this Attempt; commit and push your work now.",
            ]);
          }),
        ),
    );

    it.effect(
      "delivers the tokens warning a reattachment owes once its parent's channel is relayed",
      () =>
        withStand((stand) =>
          Effect.gen(function* () {
            const storage = new StubStorage();
            const { sink, steers } = recording();
            // The ceiling is lowered across the restart to past the warning point.
            const earlier = CheckoutRequest.make({
              ...request,
              maxAttemptTokens: Option.some(200),
            });
            const later = reattaching(
              CheckoutRequest.make({ ...request, maxAttemptTokens: Option.some(140) }),
            );
            yield* stopAfter(stand, storage, earlier, sink, "50 seconds", tokensUsed(120));
            assert.deepStrictEqual(steers(), [], "the earlier run passed no warning point");
            const executing = yield* Deferred.make<void>();
            const attach = yield* Deferred.make<void>();
            yield* inProcess(
              stand,
              { parent: () => Effect.never, storage, runtime: attachingOn(executing, attach) },
              ({ lifecycle, placeFor }) =>
                Effect.gen(function* () {
                  const prepared = yield* lifecycle.prepare(later, Effect.succeed(placeFor(later)));
                  const launch = yield* prepared.launch(sink).pipe(Effect.forkChild);
                  // The launch registers the Attempt and starts its guard before `execute` finishes
                  // reading durable storage.
                  yield* Deferred.await(executing);
                  yield* TestClock.adjust("1 second");
                  assert.deepStrictEqual(steers(), []);
                  yield* Deferred.succeed(attach, undefined);
                  for (let tick = 0; tick < 10 && steers().length === 0; tick += 1)
                    yield* TestClock.adjust("10 millis");
                  assert.deepStrictEqual(steers(), [
                    "120 of 140 tokens used by this Attempt; commit and push your work now.",
                  ]);
                  assert.strictEqual(launch.pollUnsafe(), undefined);
                  yield* Fiber.interrupt(launch);
                }),
            );
          }),
        ),
    );

    it.effect(
      "fails a reattachment whose transcript cannot be read, after stopping its parent task, and records its salvage",
      () =>
        withStand((stand) =>
          Effect.gen(function* () {
            const storage = new StubStorage();
            const { sink, steers } = recording();
            const checkout = CheckoutRequest.make({
              ...request,
              maxAttemptTokens: Option.some(100),
            });
            // The parent leaves uncommitted work; a finished child's 80 tokens and the resulting
            // warning are only in the transcript.
            yield* stopAfter(stand, storage, checkout, sink, "40 seconds", (context) =>
              writeWork(context.request.cwd).pipe(Effect.andThen(tokensUsed(80)(context))),
            );
            const warned = steers().length;
            // Records the parent task's state at each salvage; no live task may write to the checkout.
            const salvaged: Array<string> = [];
            yield* inProcess(
              stand,
              { parent: () => Effect.never, storage },
              ({ lifecycle, placeFor }) =>
                Effect.gen(function* () {
                  const prepared = yield* lifecycle.prepare(
                    reattaching(checkout),
                    Effect.succeed(placeFor(checkout)),
                  );
                  const failure = yield* prepared
                    .launch({
                      ...sink,
                      transcript: InfraFailure.make({
                        message: "Read failed",
                        cause: "storage unavailable",
                      }),
                      salvage: (salvage) =>
                        Effect.sync(() => {
                          salvaged.push(
                            `${salvage._tag} ${storage.tasks.get(ATTEMPT_ID)?.state._tag}`,
                          );
                        }),
                    })
                    .pipe(Effect.flip);
                  assert(failure._tag === "InfraFailure");
                  assert.strictEqual(
                    failure.message,
                    "Can't read the transcript of the reattached attempt, which the runaway guard needs to resume",
                  );
                }),
            );
            assert.strictEqual(storage.tasks.get(ATTEMPT_ID)?.state._tag, "canceled");
            assert.deepStrictEqual(salvaged, ["Pushed canceled"]);
            // The reattaching request's commitAuthor commits the salvage.
            const salvage = yield* originRef(stand, request.salvageRef);
            assert(Option.isSome(salvage), "the salvage is pushed");
            const author = yield* git([
              "--git-dir",
              stand.origin,
              "log",
              "-1",
              "--format=%an <%ae>",
              salvage.value,
            ]);
            assert.strictEqual(
              author.trim(),
              `${COMMIT_AUTHOR.login} <${COMMIT_AUTHOR.noreplyEmail}>`,
            );
            assert.strictEqual(steers().length, warned, "no warning is sent again");
          }),
        ),
    );

    it.effect("reattaches an Attempt without reading the unsupervised time no ceiling uses", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          const { sink } = recording();
          const tokens = CheckoutRequest.make({
            ...request,
            maxAttemptMinutes: Option.none(),
            maxAttemptTokens: Option.some(100),
          });
          yield* stopAfter(stand, storage, tokens, sink, "40 seconds");
          yield* inProcess(
            stand,
            { parent: completes, storage, runtime: unreadableTime },
            ({ lifecycle, placeFor }) =>
              Effect.gen(function* () {
                const prepared = yield* lifecycle.prepare(
                  reattaching(tokens),
                  Effect.succeed(placeFor(tokens)),
                );
                const result = yield* prepared.launch(sink);
                assert.strictEqual(result.result.message, `Completed: ${request.task}`);
              }),
          );
        }),
      ),
    );
  });
});
