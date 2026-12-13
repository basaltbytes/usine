// @module-tag git
// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { StubStorage } from "@usine/durable/testing";
import { Cause, Effect, Exit, Option } from "effect";
import { CheckoutRequest } from "../../src/executor.ts";
import {
  ATTEMPT_ID,
  childFinished,
  expectPath,
  failingOutputs,
  inProcess,
  observe,
  originRef,
  reattaching,
  recordingSink,
  refusingCancel,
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

    it.live.each([
      {
        case: "keeps its checkout with a salvage that no record names",
        refusing: false,
        pushed: true,
        disposal: "dispose Kept(unrecorded-salvage)",
      },
      {
        case: "keeps its checkout when its parent task isn't confirmed stopped",
        refusing: true,
        pushed: false,
        disposal: "dispose Kept(unconfirmed-stop)",
      },
    ])("a reattachment that can't prepare its outputs $case", ({ refusing, pushed, disposal }) =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(
            stand,
            { storage, runtime: refusingCancel({ value: refusing }) },
            ({ lifecycle, placeFor }) =>
              Effect.gen(function* () {
                const observed = observe(failingOutputs(placeFor(request)));
                const worktree = observed.place.form.layout.worktree;
                yield* writeWork(worktree);
                const exit = yield* lifecycle
                  .prepare(reattaching(), Effect.succeed(observed.place))
                  .pipe(Effect.scoped, Effect.exit);
                assert(Exit.isFailure(exit));
                assert.include(Cause.pretty(exit.cause), "node exited with code 3");
                yield* expectPath(worktree, true);
                const salvage = yield* originRef(stand, request.salvageRef);
                assert.strictEqual(Option.isSome(salvage), pushed);
                assert.deepStrictEqual(observed.events.slice(-1), [disposal]);
              }),
          );
        }),
      ),
    );
  });
});
