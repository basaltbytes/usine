import { assert, describe, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { AgentSessionId, ChildSession, SessionFinished } from "@usine/core/agent/session";
import { AttemptWindow, AttemptWindows } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { InfraFailure } from "@usine/core/attempt/failure";
import { AttemptRuntime, ParentFailed } from "@usine/durable/attempt-runtime";
import { completes, type StubParent, StubStorage } from "@usine/durable/testing";
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Result } from "effect";
import type { AttemptPlace } from "../../src/checkout/checkout.ts";
import { CheckoutRequest, ExecutorOperationError } from "../../src/executor.ts";
import {
  ATTEMPT_ID,
  COMMENT,
  LATER_COMMENT,
  COMMIT_AUTHOR,
  expectPath,
  fails,
  failsWithWork,
  git,
  inProcess,
  postSignedComments,
  reattaching,
  recordingSink,
  recovery,
  recoverySink,
  refusePushes,
  request,
  requestFor,
  type Stand,
  stopMidAttempt,
  withStand,
  working,
  writeWork,
} from "./support.ts";

/** Returns `place` with its stop, access, and disposal recorded in `events`, in order. */
const observe = (place: AttemptPlace) => {
  const events: Array<string> = [];
  const note = (event: string) => Effect.sync(() => void events.push(event));
  const held = <A, E, R>(name: string, access: Effect.Effect<A, E, R>) =>
    note(name).pipe(
      Effect.andThen(access),
      Effect.tap(() => Effect.addFinalizer(() => note(`${name} released`))),
    );
  const observed: AttemptPlace = {
    ...place,
    stop: (operation) => note(`stop ${operation}`).pipe(Effect.andThen(place.stop(operation))),
    access: {
      prepare: (brain) => held("access", place.access.prepare(brain)),
      cleanup: held("cleanup access", place.access.cleanup),
    },
    dispose: (stays) => note(`dispose ${String(stays)}`).pipe(Effect.andThen(place.dispose(stays))),
  };
  return { place: observed, events };
};

/** Returns `place` whose step `operation` reports it was reached, then blocks until interrupted. */
const blockedAt = (
  place: AttemptPlace,
  phase: "access" | "clone" | "checkout",
  reached: Deferred.Deferred<void>,
): AttemptPlace => {
  const block = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
  if (phase === "access") return { ...place, access: { ...place.access, prepare: () => block } };
  if (phase === "clone")
    return { ...place, commands: { ...place.commands, makeDirectories: () => block } };
  return {
    ...place,
    form: {
      ...place.form,
      operations: (run) => ({ ...place.form.operations(run), add: () => block }),
    },
  };
};

/** Returns the commit that `ref` points at in origin, or `None`. */
const originRef = (stand: Stand, ref: string) =>
  git([
    "--git-dir",
    stand.origin,
    "for-each-ref",
    "--format=%(objectname)",
    `refs/heads/${ref}`,
  ]).pipe(Effect.map((output) => Option.fromNullishOr(output.trim() || undefined)));

/** Removes the checkout at `layout.worktree` outside the lifecycle. */
const removeCheckout = (layout: AttemptPlace["form"]["layout"]) =>
  git(["--git-dir", layout.cache, "worktree", "remove", "--force", layout.worktree]);

/** A child session event whose answer returned at its background wait limit if `passed`. */
const childFinished = (passed: boolean) =>
  Effect.map(DateTime.now, (sentAt) =>
    AttemptChannel.OutboundEnvelope.make({
      version: AttemptChannel.PROTOCOL_VERSION,
      attemptId: ATTEMPT_ID,
      sequence: AttemptChannel.Sequence.make(1),
      sentAt,
      payload: AttemptChannel.SessionEvent.make({
        event: SessionFinished.make({
          session: ChildSession.make({
            id: AgentSessionId.make("child"),
            parentId: AgentSessionId.make("parent"),
            agent: AgentName.make("developer"),
            brain: request.agent.brain,
          }),
          backgroundWaitLimitPassed: passed,
        }),
      }),
    }),
  );

/** A parent that writes uncommitted work in its checkout, then completes. */
const completesWithWork: StubParent = (context) =>
  writeWork(context.request.cwd).pipe(Effect.andThen(completes(context)));

/** A stub runtime that fails to record a harvested result, so the report stays unharvested. */
const failingResultWrite = (stub: Layer.Layer<AttemptRuntime>) =>
  Layer.effect(
    AttemptRuntime,
    Effect.map(AttemptRuntime, (runtime) =>
      AttemptRuntime.of({
        ...runtime,
        recordResult: () =>
          InfraFailure.make({ message: "Result write failed", cause: "storage unavailable" }),
      }),
    ),
  ).pipe(Layer.provide(stub));

/** A stub runtime whose durable storage has the parent's failure from before a restart. */
const parentFailed = (stub: Layer.Layer<AttemptRuntime>) =>
  Layer.effect(
    AttemptRuntime,
    Effect.map(AttemptRuntime, (runtime) =>
      AttemptRuntime.of({
        ...runtime,
        isLive: () => Effect.succeed(false),
        finished: () =>
          Effect.succeedSome(
            ParentFailed.make({
              failure: InfraFailure.make({ message: "The parent stopped", cause: "crash" }),
            }),
          ),
      }),
    ),
  ).pipe(Layer.provide(stub));

/** A stub runtime that can't cancel a parent task while `refusing.value` is true. */
const refusingCancel = (refusing: { value: boolean }) => (stub: Layer.Layer<AttemptRuntime>) =>
  Layer.effect(
    AttemptRuntime,
    Effect.map(AttemptRuntime, (runtime) =>
      AttemptRuntime.of({
        ...runtime,
        cancel: (attemptId) =>
          refusing.value
            ? InfraFailure.make({ message: "Cancel failed", cause: "storage unavailable" })
            : runtime.cancel(attemptId),
      }),
    ),
  ).pipe(Layer.provide(stub));

describe("checkout lifecycle", () => {
  describe("release", () => {
    it.live.each([
      { push: "accepted", salvage: "Pushed", stays: false },
      { push: "refused", salvage: "Rejected", stays: true, refusal: "GH001: Large files detected" },
      { push: "failed", salvage: "Retained", stays: true, refusal: "pre-receive hook declined" },
    ] as const)(
      "records a failed Attempt's salvage before it removes the checkout; a $push push keeps it",
      ({ salvage, stays, ...push }) =>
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
                `dispose ${String(stays)}`,
              ]);
            }),
          ),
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
              assert.include(observed.events, "dispose true");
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
          assert.include(first.events, "dispose true");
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
                "dispose true",
              ]);
            }),
          ),
        ),
    );
  });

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
              yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
              const released = [...observed.events];
              const exit = yield* Fiber.await(preparing);
              assert(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause));
              assert.strictEqual(
                released.includes("access"),
                released.includes("access released"),
                "the access is released before the cancel returns",
              );
              yield* expectPath(observed.place.form.layout.worktree, false);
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
                assert.include(observed.events, "dispose false", "cancel waits for the release");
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
              const commands: Array<string> = [];
              const observed = observe({
                ...local,
                commands: {
                  ...local.commands,
                  run: (operation, command, args, options) =>
                    Effect.sync(() => commands.push([command, ...args].join(" "))).pipe(
                      Effect.andThen(local.commands.run(operation, command, args, options)),
                    ),
                },
              });
              const issued = stand.issued.length;
              const prepared = yield* lifecycle.prepare(
                reattaching(),
                Effect.succeed(observed.place),
              );
              assert.deepStrictEqual(observed.events.slice(0, 2), ["stop prepare", "access"]);
              assert.strictEqual(stand.issued.length, issued + 1);
              assert.strictEqual(prepared.workspace.worktree, local.form.layout.worktree);
              const completed = yield* prepared.launch(recordingSink().sink);
              assert.strictEqual(completed.result.message, `Completed: ${request.task}`);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
              yield* expectPath(local.form.layout.worktree, false);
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
              const place: AttemptPlace = moved
                ? { ...local, form: { ...local.form, layout: { ...layout, worktree } } }
                : local;
              const issued = stand.issued.length;
              const error = yield* lifecycle
                .prepare(reattaching(), Effect.succeed(place))
                .pipe(Effect.scoped, Effect.flip);
              assert.strictEqual(error.message, message);
              assert.strictEqual(stand.issued.length, issued);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
            }),
          );
        }),
      ),
    );
  });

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
              assert.deepStrictEqual(observed.events.slice(-1), ["dispose true"]);
              if (gone) yield* removeCheckout(observed.place.form.layout);
              refusing.value = false;
              yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
              assert.deepStrictEqual(
                salvaged.map(({ _tag }) => _tag),
                gone ? [] : ["Pushed"],
              );
              yield* expectPath(worktree, false);
              assert.deepStrictEqual(observed.events.slice(-1), ["dispose false"]);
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
                "dispose false",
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
              assert.deepStrictEqual(observed.events, ["stop cleanup", "dispose false"]);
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
              assert.deepStrictEqual(observed.events.slice(-1), ["dispose true"]);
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
            assert.deepStrictEqual(observed.events, ["dispose false"]);
          }),
        ),
      ),
    );
  });

  describe("comments", () => {
    it.live("records the comments of a failed Attempt", () =>
      withStand((stand) =>
        inProcess(stand, { parent: fails }, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            yield* postSignedComments(stand);
            const { comments, sink } = recordingSink();
            const prepared = yield* lifecycle.prepare(request, Effect.succeed(placeFor(request)));
            yield* prepared.launch(sink).pipe(Effect.flip);
            assert.deepStrictEqual(comments, [
              `issue-comment ${COMMENT}`,
              `issue-comment ${LATER_COMMENT}`,
            ]);
          }),
        ),
      ),
    );

    it.live("records only the comments a canceled Attempt posted before its window ended", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          yield* inProcess(stand, { parent: working(started) }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const posted = yield* postSignedComments(stand);
              const { comments, sink } = recordingSink({
                windows: Effect.succeed(
                  AttemptWindows.make({
                    own: Option.some(
                      AttemptWindow.make({
                        attemptId: ATTEMPT_ID,
                        startedAt: DateTime.makeUnsafe(0),
                        // The orchestrator ended the window between the two comments.
                        endedAt: Option.some(DateTime.add(posted, { minutes: 5 })),
                      }),
                    ),
                    overlapping: [],
                  }),
                ),
              });
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(placeFor(request)));
              const launch = yield* prepared.launch(sink).pipe(Effect.forkChild);
              yield* Deferred.await(started);
              yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
              yield* Fiber.join(launch).pipe(Effect.flip);
              assert.deepStrictEqual(comments, [`issue-comment ${COMMENT}`]);
            }),
          );
        }),
      ),
    );
  });
});
