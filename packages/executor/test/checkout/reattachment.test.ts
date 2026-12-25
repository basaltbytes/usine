// @module-tag git
// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { StubStorage } from "@usine/durable/testing";
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Redacted } from "effect";
import {
  CheckoutRequest,
  CodeHost,
  CredentialUnavailableError,
  WorkerCredential,
} from "../../src/executor.ts";
import {
  ATTEMPT_ID,
  childFinished,
  expectPath,
  failingOutputs,
  inProcess,
  observe,
  originRef,
  passingRetries,
  reattaching,
  recordingSink,
  removeCheckout,
  request,
  stopMidAttempt,
  withStand,
  writeWork,
} from "./support.ts";

describe("checkout lifecycle", () => {
  describe("reattachment", () => {
    it.live("takes over the checkout after a restart, then acquires new access", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isTrue(live)));
              const local = placeFor(request);
              const observed = observe(local);
              const issued = stand.issued.length;
              const completed = yield* Effect.gen(function* () {
                const prepared = yield* lifecycle.prepare(
                  reattaching(),
                  Effect.succeed(observed.place),
                );
                assert.deepStrictEqual(observed.events.slice(0, 2), ["stop prepare", "access"]);
                assert.strictEqual(stand.issued.length, issued + 1);
                assert.strictEqual(prepared.workspace.worktree, local.form.layout.worktree);
                return yield* prepared.launch(recordingSink().sink);
              }).pipe(Effect.scoped);
              assert.strictEqual(completed.result.message, `Completed: ${request.task}`);
              assert.strictEqual(observed.events.at(-1), "dispose Removed");
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
              yield* expectPath(local.form.layout.worktree, false);
              const { commands } = observed;
              assert(
                commands.some((line) => line.includes("update-ref")),
                "commands are recorded",
              );
              for (const fresh of ["clone", "fetch", "worktree add"])
                assert(!commands.some((line) => line.includes(fresh)), `no ${fresh}`);
            }),
          );
        }),
      ),
    );

    it.live(
      "salvages a reattached Attempt that succeeded at its wait limit, with the limit it ran with",
      () =>
        withStand((stand) =>
          Effect.gen(function* () {
            const storage = new StubStorage();
            yield* stopMidAttempt(
              stand,
              storage,
              CheckoutRequest.make({ ...request, maxBackgroundWaitMinutes: Option.some(10) }),
            );
            yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
              Effect.gen(function* () {
                yield* writeWork(placeFor(request).form.layout.worktree);
                const finished = yield* childFinished(true);
                const { salvaged, sink } = recordingSink({
                  transcript: Effect.succeed([finished]),
                });
                // The operator removed the limit before the restart.
                const prepared = yield* lifecycle.prepare(
                  reattaching(
                    CheckoutRequest.make({ ...request, maxBackgroundWaitMinutes: Option.none() }),
                  ),
                  Effect.succeed(placeFor(request)),
                );
                yield* prepared.launch(sink);
                assert.deepStrictEqual(
                  salvaged.map(({ _tag }) => _tag),
                  ["Pushed"],
                );
              }),
            );
          }),
        ),
    );

    it.live.each([
      {
        case: "its checkout is gone",
        moved: false,
        message: "The reattached attempt's checkout no longer exists",
      },
      {
        case: "its parent task was created for another checkout",
        moved: true,
        message: "The reattached attempt's checkout isn't on the machine of this local worker",
      },
    ])("fails without access and cancels the parent task when $case", ({ moved, message }) =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const local = placeFor(request);
              const { layout } = local.form;
              const worktree = `${layout.worktree}-moved`;
              if (!moved) yield* removeCheckout(layout);
              const observed = observe(
                moved
                  ? { ...local, form: { ...local.form, layout: { ...layout, worktree } } }
                  : local,
              );
              const issued = stand.issued.length;
              const error = yield* lifecycle
                .prepare(reattaching(), Effect.succeed(observed.place))
                .pipe(Effect.scoped, Effect.flip);
              assert.strictEqual(error.message, message);
              assert.strictEqual(stand.issued.length, issued);
              assert.deepStrictEqual(observed.events, ["dispose Kept(recovery)"]);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
            }),
          );
        }),
      ),
    );

    it.live("asks GitHub for the token again until it answers, and keeps the parent task", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          let asked = 0;
          const credentials = Layer.succeed(CodeHost)({
            cloneUrl: (name) => `https://github.com/${name}.git`,
            webUrl: (name) => `https://github.com/${name}`,
            credential: (repository) => {
              asked++;
              return asked <= 2
                ? CredentialUnavailableError.make({
                    repository,
                    reason: "unreachable",
                    message: "GitHub answered 502",
                    cause: new Error("502"),
                  })
                : Effect.map(DateTime.now, (now) =>
                    WorkerCredential.make({
                      value: Redacted.make("checkout-test-token"),
                      expiresAt: DateTime.add(now, { hours: 1 }),
                    }),
                  );
            },
          });
          yield* inProcess(stand, { storage, credentials }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const place = placeFor(request);
              const prepared = yield* passingRetries(
                lifecycle.prepare(reattaching(), Effect.succeed(place)),
              );
              assert.strictEqual(asked, 3);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isTrue(live)));
              const completed = yield* prepared.launch(recordingSink().sink);
              assert.strictEqual(completed.result.message, `Completed: ${request.task}`);
            }),
          );
        }),
      ),
    );

    it.live("fails at once when GitHub refuses the token", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          let asked = 0;
          const credentials = Layer.succeed(CodeHost)({
            cloneUrl: (name) => `https://github.com/${name}.git`,
            webUrl: (name) => `https://github.com/${name}`,
            credential: (repository) => {
              asked++;
              return CredentialUnavailableError.make({
                repository,
                reason: "refused",
                message: "The installation doesn't cover acme/demo",
                cause: new Error("404"),
              });
            },
          });
          yield* inProcess(stand, { storage, credentials }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const place = placeFor(request);
              const error = yield* lifecycle
                .prepare(reattaching(), Effect.succeed(place))
                .pipe(Effect.scoped, Effect.flip);
              assert.strictEqual(error._tag, "CredentialUnavailableError");
              assert.strictEqual(asked, 1);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
              yield* expectPath(place.form.layout.worktree, true);
            }),
          );
        }),
      ),
    );

    it.live("keeps the checkout and its work until its tries run out, then stops the parent", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const { events, place } = observe(failingOutputs(placeFor(request)));
              const { worktree } = place.form.layout;
              yield* writeWork(worktree);
              const error = yield* passingRetries(
                lifecycle.prepare(reattaching(), Effect.succeed(place)).pipe(Effect.scoped),
              ).pipe(Effect.flip);
              assert.include(error.message, "node exited with code 3");
              const disposals = events.filter((event) => event.startsWith("dispose"));
              assert.isAbove(disposals.length, 1);
              assert.deepStrictEqual([...new Set(disposals)], ["dispose Kept(reattach)"]);
              yield* expectPath(`${worktree}/work.txt`, true);
              const salvage = yield* originRef(stand, request.salvageRef);
              assert.isTrue(
                Option.isNone(salvage),
                "the engine's recovery salvages and records it",
              );
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
            }),
          );
        }),
      ),
    );

    it.live("keeps the checkout when the process stops before the reattached launch", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const { worktree } = placeFor(request).form.layout;
              const prepared = yield* Deferred.make<void>();
              const stopped = yield* lifecycle
                .prepare(reattaching(), Effect.succeed(placeFor(request)))
                .pipe(
                  Effect.andThen(Deferred.succeed(prepared, undefined)),
                  Effect.andThen(Effect.never),
                  Effect.scoped,
                  Effect.forkChild,
                );
              yield* Deferred.await(prepared);
              yield* Fiber.interrupt(stopped);
              yield* expectPath(worktree, true);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isTrue(live)));
            }),
          );
        }),
      ),
    );
  });
});
