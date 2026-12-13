// @module-tag git
// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import type { StubParent } from "@usine/durable/testing";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import {
  ATTEMPT_ID,
  blockedAt,
  expectPath,
  inProcess,
  observe,
  recordingSink,
  request,
  requestFor,
  withStand,
  working,
  writeWork,
} from "./support.ts";

describe("checkout lifecycle", () => {
  describe("cancellation", () => {
    it.live.each(["admission", "access", "clone", "checkout"] as const)(
      "a cancel during the %s phase returns after the release",
      (phase) =>
        withStand((stand) =>
          inProcess(stand, {}, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const reached = yield* Deferred.make<void>();
              const observed = observe(placeFor(request));
              const admit =
                phase === "admission"
                  ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.succeed(blockedAt(observed.place, phase, reached));
              const preparing = yield* lifecycle
                .prepare(request, admit)
                .pipe(Effect.scoped, Effect.forkChild);
              yield* Deferred.await(reached);
              const { layout } = observed.place.form;
              if (phase === "clone") yield* expectPath(layout.staging, true, "the clone started");
              if (phase === "checkout")
                yield* expectPath(layout.worktree, true, "it is checked out");
              yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
              const released = [...observed.events];
              const exit = yield* Fiber.await(preparing);
              assert(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause));
              if (phase !== "admission")
                assert.strictEqual(observed.events.at(-1), "dispose Removed");
              assert.strictEqual(
                released.includes("access"),
                released.includes("access released"),
                "the access is released before the cancel returns",
              );
              yield* expectPath(layout.worktree, false);
              yield* expectPath(layout.staging, false);
              yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
            }),
          ),
        ),
    );

    it.live("a cancel while waiting for the clone lock acquires no access", () =>
      withStand((stand) =>
        inProcess(stand, {}, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            const [holding, waiting] = [requestFor(1), requestFor(2)];
            const reached = yield* Deferred.make<void>();
            const first = yield* lifecycle
              .prepare(holding, Effect.succeed(blockedAt(placeFor(holding), "clone", reached)))
              .pipe(Effect.scoped, Effect.forkChild);
            yield* Deferred.await(reached);
            const second = yield* lifecycle
              .prepare(waiting, Effect.succeed(placeFor(waiting)))
              .pipe(Effect.scoped, Effect.forkChild);
            yield* Effect.sleep("50 millis");
            yield* lifecycle.cancel(waiting.attemptId, "cancel");
            const exit = yield* Fiber.await(second);
            assert(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause));
            assert.deepStrictEqual(stand.issued, [holding.attemptId]);
            yield* Fiber.interrupt(first);
          }),
        ),
      ),
    );

    it.live("a canceled prepared Attempt can't launch and is released", () =>
      withStand((stand) =>
        inProcess(stand, {}, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            const observed = observe(placeFor(request));
            const prepared = yield* lifecycle.prepare(request, Effect.succeed(observed.place));
            yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
            yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
            assert.include(observed.events, "access released");
            yield* expectPath(observed.place.form.layout.worktree, false);
            const failure = yield* prepared.launch(recordingSink().sink).pipe(Effect.flip);
            assert.strictEqual(failure._tag, "InfraFailure");
          }),
        ),
      ),
    );

    it.live(
      "repeated cancellation of a launched Attempt returns after release and keeps the first failure",
      () =>
        withStand((stand) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            yield* inProcess(stand, { parent: working(started) }, ({ lifecycle, placeFor }) =>
              Effect.gen(function* () {
                const observed = observe(placeFor(request));
                const prepared = yield* lifecycle.prepare(request, Effect.succeed(observed.place));
                const launch = yield* prepared.launch(recordingSink().sink).pipe(Effect.forkChild);
                yield* Deferred.await(started);
                yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
                assert.include(observed.events, "dispose Removed", "cancel waits for the release");
                yield* expectPath(observed.place.form.layout.worktree, false);
                yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
                const failure = yield* Fiber.join(launch).pipe(Effect.flip);
                assert.strictEqual(failure._tag, "AgentFailure");
                assert.strictEqual(failure.message, "The parent task was canceled");
                yield* lifecycle
                  .isLive(ATTEMPT_ID)
                  .pipe(Effect.map((live) => assert.isFalse(live)));
              }),
            );
          }),
        ),
    );

    it.live("concurrent cancellation waits for the salvage and keeps the launch failure", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const parent: StubParent = (context) =>
            writeWork(context.request.cwd).pipe(Effect.andThen(working(started)(context)));
          yield* inProcess(stand, { parent }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const recording = yield* Deferred.make<void>();
              const finish = yield* Deferred.make<void>();
              const { salvaged, sink } = recordingSink();
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(placeFor(request)));
              const launch = yield* prepared
                .launch({
                  ...sink,
                  salvage: (salvage) =>
                    Deferred.succeed(recording, undefined).pipe(
                      Effect.andThen(Deferred.await(finish)),
                      Effect.andThen(sink.salvage(salvage)),
                    ),
                })
                .pipe(Effect.forkChild);
              yield* Deferred.await(started);
              const first = yield* lifecycle.cancel(ATTEMPT_ID, "cancel").pipe(Effect.forkChild);
              yield* Deferred.await(recording);
              const second = yield* lifecycle.cancel(ATTEMPT_ID, "cancel").pipe(Effect.forkChild);
              yield* Effect.sleep("50 millis");
              assert.isUndefined(first.pollUnsafe(), "the first cancel waits for the salvage");
              assert.isUndefined(second.pollUnsafe(), "the repeated cancel waits for the salvage");
              yield* Deferred.succeed(finish, undefined);
              yield* Fiber.join(first);
              yield* Fiber.join(second);
              assert.deepStrictEqual(
                salvaged.map(({ _tag }) => _tag),
                ["Pushed"],
              );
              const failure = yield* Fiber.join(launch).pipe(Effect.flip);
              assert.strictEqual(failure.message, "The parent task was canceled");
            }),
          );
        }),
      ),
    );
  });
});
