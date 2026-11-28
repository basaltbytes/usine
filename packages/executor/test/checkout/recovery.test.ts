import { assert, describe, it } from "@effect/vitest";
import { InfraFailure } from "@usine/core/attempt/failure";
import { StubStorage } from "@usine/durable/testing";
import { Effect, Exit, Option, Result } from "effect";
import {
  ATTEMPT_ID,
  COMMENT,
  COMMIT_AUTHOR,
  expectPath,
  failsWithWork,
  git,
  inProcess,
  LATER_COMMENT,
  observe,
  parentFailed,
  postSignedComments,
  recordingSink,
  recovery,
  recoverySink,
  refusePushes,
  refusingCancel,
  removeCheckout,
  request,
  stopMidAttempt,
  withStand,
  writeWork,
} from "./support.ts";

describe("checkout lifecycle", () => {
  describe("kept checkouts", () => {
    it.live.each([
      { case: "salvages and removes it", gone: false },
      { case: "reports that nothing stays when it is gone", gone: true },
    ])("a cancel that confirms an unconfirmed stop $case", ({ gone }) =>
      withStand((stand) => {
        const refusing = { value: true };
        return inProcess(
          stand,
          { parent: failsWithWork, runtime: refusingCancel(refusing) },
          ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const observed = observe(placeFor(request));
              const worktree = observed.place.form.layout.worktree;
              const { salvaged, sink } = recordingSink();
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(observed.place));
              const failure = yield* prepared.launch(sink).pipe(Effect.flip);
              assert.strictEqual(failure.message, "The parent stopped");
              assert.deepStrictEqual(salvaged, []);
              yield* expectPath(worktree, true, "the checkout stays while its parent may run");
              assert.deepStrictEqual(observed.events.slice(-1), ["dispose Kept(unconfirmed-stop)"]);
              if (gone) yield* removeCheckout(observed.place.form.layout);
              refusing.value = false;
              yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
              assert.deepStrictEqual(
                salvaged.map(({ _tag }) => _tag),
                gone ? [] : ["Pushed"],
              );
              yield* expectPath(worktree, false);
              assert.deepStrictEqual(observed.events.slice(-1), ["dispose Removed"]);
            }),
        );
      }),
    );
  });

  describe("recovery", () => {
    it.live("salvages and removes a crashed Attempt's checkout with new access", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const observed = observe(placeFor(request));
              yield* writeWork(observed.place.form.layout.worktree);
              const { salvaged, sink } = recoverySink();
              const recovered = yield* lifecycle.recover(
                recovery(),
                sink,
                Effect.succeed(COMMIT_AUTHOR),
                Effect.succeed({ place: observed.place, listed: true }),
              );
              assert.strictEqual(recovered, "found");
              assert.deepStrictEqual(
                salvaged.map(({ _tag }) => _tag),
                ["Pushed"],
              );
              yield* expectPath(observed.place.form.layout.worktree, false);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
              assert.deepStrictEqual(observed.events, [
                "cleanup access",
                "stop cleanup",
                "cleanup access released",
                "dispose Removed",
              ]);
              const author = yield* git([
                "--git-dir",
                stand.origin,
                "log",
                "-1",
                "--format=%an",
                request.salvageRef,
              ]);
              assert.strictEqual(author.trim(), COMMIT_AUTHOR.login);
            }),
          );
        }),
      ),
    );

    it.live.each([
      { case: "a succeeded Attempt", attempt: recovery({ succeeded: true }) },
      { case: "a read Loop's Attempt", attempt: recovery({ permissions: "read" }) },
    ])("removes the checkout of $case without access or salvage", ({ attempt }) =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const observed = observe(placeFor(request));
              yield* writeWork(observed.place.form.layout.worktree);
              const { salvaged, sink } = recoverySink();
              const issued = stand.issued.length;
              const recovered = yield* lifecycle.recover(
                attempt,
                sink,
                Effect.die("an Attempt without salvage needs no commit author"),
                Effect.succeed({ place: observed.place, listed: true }),
              );
              assert.strictEqual(recovered, "found");
              assert.deepStrictEqual(salvaged, []);
              assert.strictEqual(stand.issued.length, issued);
              yield* expectPath(observed.place.form.layout.worktree, false);
              assert.deepStrictEqual(observed.events, ["stop cleanup", "dispose Removed"]);
            }),
          );
        }),
      ),
    );

    it.live("keeps a crashed Attempt's checkout whose salvage isn't pushed", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* refusePushes(stand, "pre-receive hook declined");
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const observed = observe(placeFor(request));
              yield* writeWork(observed.place.form.layout.worktree);
              const { salvaged, sink } = recoverySink();
              yield* lifecycle.recover(
                recovery(),
                sink,
                Effect.succeed(COMMIT_AUTHOR),
                Effect.succeed({ place: observed.place, listed: true }),
              );
              assert.deepStrictEqual(
                salvaged.map(({ _tag }) => _tag),
                ["Retained"],
              );
              yield* expectPath(observed.place.form.layout.worktree, true);
              assert.deepStrictEqual(observed.events.slice(-1), ["dispose Kept(unpreserved-work)"]);
            }),
          );
        }),
      ),
    );

    it.live("keeps a crashed Attempt's checkout whose salvage can't be recorded", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const observed = observe(placeFor(request));
              yield* writeWork(observed.place.form.layout.worktree);
              const { sink } = recoverySink();
              const exit = yield* lifecycle
                .recover(
                  recovery(),
                  {
                    ...sink,
                    salvage: () =>
                      Effect.fail(
                        InfraFailure.make({ message: "database unavailable", cause: "outage" }),
                      ),
                  },
                  Effect.succeed(COMMIT_AUTHOR),
                  Effect.succeed({ place: observed.place, listed: true }),
                )
                .pipe(Effect.exit);
              assert(Exit.isFailure(exit));
              yield* expectPath(observed.place.form.layout.worktree, true);
              assert.deepStrictEqual(observed.events.slice(-1), ["dispose Kept(recovery)"]);
            }),
          );
        }),
      ),
    );

    it.live("records the comments of an open Attempt whose parent failed before the restart", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* postSignedComments(stand);
          yield* inProcess(stand, { storage, runtime: parentFailed }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const { comments, salvaged, sink } = recoverySink();
              yield* lifecycle.recover(
                recovery(),
                sink,
                Effect.succeed(COMMIT_AUTHOR),
                Effect.succeed({ place: placeFor(request), listed: true }),
              );
              assert.deepStrictEqual(comments, [
                `issue-comment ${COMMENT}`,
                `issue-comment ${LATER_COMMENT}`,
              ]);
              assert.deepStrictEqual(salvaged, []);
              const outcome = yield* lifecycle.outcome(ATTEMPT_ID);
              assert(Option.isSome(outcome) && Result.isFailure(outcome.value));
            }),
          );
        }),
      ),
    );

    it.live("returns gone without salvage when the checkout isn't listed", () =>
      withStand((stand) =>
        inProcess(stand, {}, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            const observed = observe(placeFor(request));
            const { salvaged, sink } = recoverySink();
            const recovered = yield* lifecycle.recover(
              recovery(),
              sink,
              Effect.die("a recovery without a checkout has nothing to salvage"),
              Effect.succeed({ place: observed.place, listed: false }),
            );
            assert.strictEqual(recovered, "gone");
            assert.deepStrictEqual(salvaged, []);
            assert.deepStrictEqual(observed.events, ["dispose Removed"]);
          }),
        ),
      ),
    );

    it.live("returns gone without salvage when a listed checkout no longer exists", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const observed = observe(placeFor(request));
              yield* removeCheckout(observed.place.form.layout);
              const { salvaged, sink } = recoverySink();
              const recovered = yield* lifecycle.recover(
                recovery(),
                sink,
                Effect.die("a recovery without a checkout has nothing to salvage"),
                Effect.succeed({ place: observed.place, listed: true }),
              );
              assert.strictEqual(recovered, "gone");
              assert.deepStrictEqual(salvaged, []);
              assert.deepStrictEqual(observed.events, ["dispose Removed"]);
            }),
          );
        }),
      ),
    );
  });
});
