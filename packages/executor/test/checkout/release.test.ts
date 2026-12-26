// @module-tag git
// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import {
  InfraFailure,
  isAutoRetryableFailure,
  isBranchUnpushed,
} from "@usine/core/attempt/failure";
import { StubStorage } from "@usine/durable/testing";
import { Cause, Effect, Exit, Option, Result } from "effect";
import { CheckoutRequest, ExecutorOperationError } from "../../src/executor.ts";
import {
  ATTEMPT_ID,
  childFinished,
  completesOnBranch,
  completesWithWork,
  expectPath,
  failingResultWrite,
  fails,
  failsWithWork,
  git,
  inProcess,
  observe,
  originRef,
  reattaching,
  recordingSink,
  refusePushes,
  request,
  requestFor,
  withStand,
} from "./support.ts";

describe("checkout lifecycle", () => {
  describe("release", () => {
    it.live.each([
      { push: "accepted", salvage: "Pushed", stays: false, disposal: "dispose Removed" },
      {
        push: "refused",
        salvage: "Rejected",
        stays: true,
        disposal: "dispose Kept(unpreserved-work)",
        refusal: "GH001: Large files detected",
      },
      {
        push: "failed",
        salvage: "Retained",
        stays: true,
        disposal: "dispose Kept(unpreserved-work)",
        refusal: "pre-receive hook declined",
      },
    ] as const)(
      "records a failed Attempt's salvage before it removes the checkout; a $push push keeps it",
      ({ salvage, stays, disposal, ...push }) =>
        withStand((stand) =>
          inProcess(stand, { parent: failsWithWork }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              if ("refusal" in push) yield* refusePushes(stand, push.refusal);
              const observed = observe(placeFor(request));
              const worktree = observed.place.form.layout.worktree;
              const { salvaged, sink } = recordingSink();
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(observed.place));
              const failure = yield* prepared
                .launch({
                  ...sink,
                  salvage: (recorded) =>
                    expectPath(worktree, true, "the salvage is recorded before removal").pipe(
                      Effect.andThen(sink.salvage(recorded)),
                    ),
                })
                .pipe(Effect.flip);
              assert.strictEqual(failure.message, "The parent stopped");
              assert.deepStrictEqual(
                salvaged.map(({ _tag }) => _tag),
                [salvage],
              );
              yield* expectPath(worktree, stays);
              const pushed = yield* originRef(stand, request.salvageRef);
              assert.strictEqual(Option.isSome(pushed), salvage === "Pushed");
              assert.deepStrictEqual(observed.events, [
                "access",
                "stop cleanup",
                "access released",
                disposal,
              ]);
            }),
          ),
        ),
    );

    it.live("fails and salvages a success whose branch isn't on origin, and the retry has it", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const checkout = CheckoutRequest.make({ ...request, requiresCi: true });
          const parent = completesOnBranch("issue-42");
          const storage = new StubStorage();
          const { worktree } = yield* inProcess(stand, {}, ({ placeFor }) =>
            Effect.succeed(placeFor(checkout).form.layout),
          );
          const salvage = yield* inProcess(stand, { parent, storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const { salvaged, sink } = recordingSink();
              const prepared = yield* lifecycle.prepare(
                checkout,
                Effect.succeed(placeFor(checkout)),
              );
              const failure = yield* Effect.flip(prepared.launch(sink));
              assert.strictEqual(
                failure.message,
                "The agent session ended without pushing its branch.",
              );
              assert.isTrue(isAutoRetryableFailure(failure));
              assert.isTrue(isBranchUnpushed(failure));
              const [recorded] = salvaged;
              assert(recorded?._tag === "Pushed");
              return recorded;
            }),
          );
          const pushed = yield* originRef(stand, salvage.ref);
          assert.deepStrictEqual(pushed, Option.some<string>(salvage.commit));
          yield* expectPath(worktree, false);
          // A process that stops here hasn't recorded the failure in the Run yet.
          yield* inProcess(stand, { storage, parent: fails }, ({ lifecycle }) =>
            Effect.gen(function* () {
              const live = yield* lifecycle.isLive(ATTEMPT_ID);
              assert.isFalse(live, "no checkout is left to reattach");
              const stored = yield* lifecycle.outcome(ATTEMPT_ID);
              assert(Option.isSome(stored) && Result.isFailure(stored.value));
              assert.isTrue(isBranchUnpushed(stored.value.failure));
            }),
          );
          const retry = CheckoutRequest.make({ ...requestFor(2), resume: Option.some(salvage) });
          yield* inProcess(stand, {}, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const { workspace } = yield* lifecycle.prepare(
                retry,
                Effect.succeed(placeFor(retry)),
              );
              const head = yield* git(["rev-parse", "HEAD"], workspace.worktree);
              assert.strictEqual(head.trim(), salvage.commit);
              yield* expectPath(`${workspace.worktree}/work.txt`, true);
            }),
          );
        }),
      ),
    );

    it.live.each([
      { ending: "the engine confirms the stop", stops: true },
      { ending: "a restart harvests it again", stops: false },
    ])("keeps an unpushed checkout whose failure can't be stored until $ending", ({ stops }) =>
      withStand((stand) =>
        Effect.gen(function* () {
          const checkout = CheckoutRequest.make({ ...request, requiresCi: true });
          const parent = completesOnBranch("issue-42");
          const storage = new StubStorage();
          const { salvaged, sink } = recordingSink();
          const worktree = yield* inProcess(
            stand,
            { parent, storage, runtime: failingResultWrite },
            ({ lifecycle, placeFor }) =>
              Effect.gen(function* () {
                const place = placeFor(checkout);
                yield* Effect.gen(function* () {
                  const prepared = yield* lifecycle.prepare(checkout, Effect.succeed(place));
                  const failure = yield* Effect.flip(prepared.launch(sink));
                  assert.isTrue(isBranchUnpushed(failure));
                }).pipe(Effect.scoped);
                const { worktree } = place.form.layout;
                yield* expectPath(worktree, true, "the checkout stays until the stop");
                assert.deepStrictEqual(salvaged, []);
                if (stops) yield* lifecycle.cancel(ATTEMPT_ID, "failed");
                return worktree;
              }),
          );
          if (!stops)
            yield* inProcess(stand, { storage, parent: fails }, ({ lifecycle, placeFor }) =>
              Effect.gen(function* () {
                const live = yield* lifecycle.isLive(ATTEMPT_ID);
                assert.isTrue(live, "the report is harvested again");
                const prepared = yield* lifecycle.prepare(
                  reattaching(checkout),
                  Effect.succeed(placeFor(checkout)),
                );
                const failure = yield* Effect.flip(prepared.launch(sink));
                assert.isTrue(isBranchUnpushed(failure));
              }).pipe(Effect.scoped),
            );
          assert.deepStrictEqual(
            salvaged.map(({ _tag }) => _tag),
            ["Pushed"],
          );
          yield* expectPath(worktree, false);
        }),
      ),
    );

    it.live(
      "keeps the checkout and fails the salvage result when the salvage can't be stored",
      () =>
        withStand((stand) =>
          inProcess(stand, { parent: failsWithWork }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const observed = observe(placeFor(request));
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(observed.place));
              const exit = yield* prepared
                .launch(
                  recordingSink({
                    salvage: () =>
                      Effect.fail(
                        InfraFailure.make({ message: "database unavailable", cause: "outage" }),
                      ),
                  }).sink,
                )
                .pipe(Effect.exit);
              assert(Exit.isFailure(exit));
              assert.include(Cause.pretty(exit.cause), "database unavailable");
              const pushed = yield* originRef(stand, request.salvageRef);
              assert(Option.isSome(pushed), "the work is pushed");
              yield* expectPath(observed.place.form.layout.worktree, true);
              assert.include(observed.events, "dispose Kept(unrecorded-salvage)");
            }),
          ),
        ),
    );

    it.live.each([
      { case: "a child answered at the wait limit", limit: 10, passed: true, salvaged: ["Pushed"] },
      {
        case: "its transcript can't be read with a wait limit",
        limit: 10,
        passed: false,
        unreadable: true,
        salvaged: ["Pushed"],
      },
      { case: "no child answered at the wait limit", limit: 10, passed: false, salvaged: [] },
      { case: "it ran without a wait limit", passed: true, salvaged: [] },
    ])(
      "salvages a succeeded Attempt's checkout only if $case",
      ({ limit, passed, unreadable, salvaged: expected }) =>
        withStand((stand) =>
          inProcess(stand, { parent: completesWithWork }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const checkout = CheckoutRequest.make({
                ...request,
                maxBackgroundWaitMinutes: Option.fromNullishOr(limit),
              });
              const finished = yield* childFinished(passed);
              const { salvaged, sink } = recordingSink({
                transcript:
                  unreadable === true
                    ? Effect.fail(InfraFailure.make({ message: "unavailable", cause: "outage" }))
                    : Effect.succeed([finished]),
              });
              const prepared = yield* lifecycle.prepare(
                checkout,
                Effect.succeed(placeFor(checkout)),
              );
              const completed = yield* prepared.launch(sink);
              assert.strictEqual(completed.result.message, `Completed: ${request.task}`);
              assert.deepStrictEqual(
                salvaged.map(({ _tag }) => _tag),
                expected,
              );
              yield* expectPath(placeFor(checkout).form.layout.worktree, false);
            }),
          ),
        ),
    );

    it.live("keeps a completed checkout whose result can't be stored, for a reattachment", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          const { sink } = recordingSink();
          const first = yield* inProcess(
            stand,
            { storage, runtime: failingResultWrite },
            ({ lifecycle, placeFor }) =>
              Effect.gen(function* () {
                const observed = observe(placeFor(request));
                const prepared = yield* lifecycle.prepare(request, Effect.succeed(observed.place));
                const completed = yield* prepared.launch(sink);
                assert.strictEqual(completed.result.message, `Completed: ${request.task}`);
                yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isTrue(live)));
                return observed;
              }),
          );
          const worktree = first.place.form.layout.worktree;
          yield* expectPath(worktree, true, "the checkout stays until the result is stored");
          assert.include(first.events, "dispose Kept(reattach)");
          // A new process harvests the same checkout from the stored parent report.
          yield* inProcess(stand, { storage, parent: fails }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const prepared = yield* lifecycle.prepare(
                reattaching(),
                Effect.succeed(placeFor(request)),
              );
              const completed = yield* prepared.launch(sink);
              assert.strictEqual(completed.result.message, `Completed: ${request.task}`);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
            }),
          );
          yield* expectPath(worktree, false);
        }),
      ),
    );

    it.live(
      "keeps the checkout when stopping its children fails, and still releases the access",
      () =>
        withStand((stand) =>
          inProcess(stand, { parent: failsWithWork }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const local = placeFor(request);
              const observed = observe({
                ...local,
                stop: (operation) =>
                  operation === "cleanup"
                    ? Effect.fail(
                        ExecutorOperationError.make({
                          operation,
                          message: "The stop request was lost",
                          cause: new Error("lost"),
                        }),
                      )
                    : local.stop(operation),
              });
              const { salvaged, sink } = recordingSink();
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(observed.place));
              const failure = yield* prepared.launch(sink).pipe(Effect.flip);
              assert.strictEqual(failure.message, "The parent stopped");
              assert.deepStrictEqual(salvaged, []);
              yield* expectPath(local.form.layout.worktree, true);
              assert.deepStrictEqual(observed.events, [
                "access",
                "stop cleanup",
                "access released",
                "dispose Kept(unconfirmed-stop)",
              ]);
            }),
          ),
        ),
    );
  });
});
