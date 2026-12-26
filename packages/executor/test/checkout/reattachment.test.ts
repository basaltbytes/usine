// @module-tag git
// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { StubStorage } from "@usine/durable/testing";
import {
  Clock,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Predicate,
  Queue,
  Redacted,
} from "effect";
import { TestClock } from "effect/testing";
import type { AttemptPlace } from "../../src/checkout/checkout.ts";
import {
  CheckoutRequest,
  CodeHost,
  CredentialUnavailableError,
  type ExecutorError,
  ExecutorOperationError,
  WorkerCapabilityError,
  WorkerCredential,
} from "../../src/executor.ts";
import {
  ATTEMPT_ID,
  blockedWithAccess,
  childFinished,
  expectPath,
  failingOutputs,
  inProcess,
  observe,
  originRef,
  reattaching,
  recordingSink,
  removeCheckout,
  request,
  retryFor,
  stopMidAttempt,
  withStand,
  writeWork,
} from "./support.ts";

const unreachable = ExecutorOperationError.make({
  operation: "prepare",
  message: "The machine can't be reached",
  cause: new Error("ssh exited with code 255"),
});
const containerRuntimeDown = WorkerCapabilityError.make({
  worker: request.worker,
  capability: "container",
  message: "Docker doesn't respond",
  cause: new Error("docker exited with code 1"),
});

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
              const place = Effect.succeed(placeFor(request));
              const prepared = yield* lifecycle.prepare(reattaching(), place);
              assert.strictEqual(asked, 3);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isTrue(live)));
              const completed = yield* prepared.launch(recordingSink().sink);
              assert.strictEqual(completed.result.message, `Completed: ${request.task}`);
            }),
          );
        }),
      ),
    );

    it.live.each([
      { minutes: 15, tries: 34, last: 871 },
      { minutes: 1, tries: 6, last: 31 },
    ])(
      "tries again after growing waits, and fails once its limit of $minutes minutes has passed",
      ({ minutes, tries, last }) =>
        withStand((stand) =>
          Effect.gen(function* () {
            const storage = new StubStorage();
            yield* stopMidAttempt(stand, storage);
            yield* inProcess(stand, { storage }, ({ lifecycle }) =>
              Effect.gen(function* () {
                const seconds: Array<number> = [];
                const tried = yield* Deferred.make<void>();
                const place = Clock.currentTimeMillis.pipe(
                  Effect.tap((now) => Effect.sync(() => void seconds.push(now / 1000))),
                  Effect.andThen(Deferred.succeed(tried, undefined)),
                  Effect.andThen(Effect.fail(unreachable)),
                );
                const retry = yield* retryFor(minutes);
                const failing = yield* lifecycle
                  .prepare(reattaching(), place, retry)
                  .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
                yield* Deferred.await(tried);
                yield* TestClock.adjust(Duration.millis(minutes * 60_000 - 1));
                assert.isUndefined(failing.pollUnsafe(), "it waits until the limit passes");
                yield* TestClock.adjust("1 millis");
                const error = yield* Fiber.join(failing);
                assert.strictEqual(error, unreachable);
                assert.deepStrictEqual(
                  seconds.slice(0, 8),
                  [0, 1, 3, 7, 15, 31, 61, 91].slice(0, tries),
                );
                assert.lengthOf(seconds, tries);
                assert.strictEqual(seconds.at(-1), last);
              }).pipe(Effect.provide(TestClock.layer())),
            );
          }),
        ),
    );

    it.live("interrupts a try that still runs when the limit passes, and releases its access", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const reached = yield* Deferred.make<void>();
              const { events, place } = observe(blockedWithAccess(placeFor(request), reached));
              const slow = Effect.addFinalizer(() =>
                TestClock.withLive(Effect.sleep("50 millis")).pipe(
                  Effect.andThen(Effect.sync(() => void events.push("place released"))),
                ),
              ).pipe(Effect.as(place));
              const retry = yield* retryFor(7);
              const failing = yield* lifecycle
                .prepare(reattaching(), slow, retry)
                .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
              yield* Deferred.await(reached);
              yield* TestClock.adjust("7 minutes");
              const error = yield* Fiber.join(failing);
              assert.strictEqual(
                error.message,
                "The limit settings.max_reattach_minutes (7) passed before the attempt was reattached",
              );
              assert.deepStrictEqual(events, [
                "stop prepare",
                "access",
                "stop cleanup",
                "access released",
                "dispose Kept(reattach)",
                "place released",
              ]);
              yield* expectPath(place.form.layout.worktree, true);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
            }).pipe(Effect.provide(TestClock.layer())),
          );
        }),
      ),
    );

    it.live("reads the reattachment limit that the Attempt started with after a restart", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(
            stand,
            storage,
            CheckoutRequest.make({ ...request, maxReattachMinutes: Option.some(20) }),
          );
          yield* inProcess(stand, { storage }, ({ lifecycle }) =>
            Effect.gen(function* () {
              const minutes = yield* lifecycle.maxReattachMinutes(ATTEMPT_ID);
              assert.deepStrictEqual(minutes, Option.some(20));
            }),
          );
        }),
      ),
    );

    it.live("without a limit, tries again for hours and reattaches once the worker answers", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const outage = Duration.toMillis("3 hours");
              const tried = yield* Deferred.make<void>();
              const place = Effect.gen(function* () {
                yield* Deferred.succeed(tried, undefined);
                if ((yield* Clock.currentTimeMillis) < outage) return yield* unreachable;
                return placeFor(request);
              });
              const reattached = yield* lifecycle
                .prepare(reattaching(), place)
                .pipe(Effect.forkChild);
              yield* Deferred.await(tried);
              yield* TestClock.adjust("2 hours");
              assert.isUndefined(reattached.pollUnsafe(), "it still tries");
              yield* TestClock.adjust("61 minutes");
              const { workspace } = yield* Fiber.join(reattached);
              assert.strictEqual(workspace.worktree, placeFor(request).form.layout.worktree);
            }).pipe(Effect.provide(TestClock.layer())),
          );
        }),
      ),
    );

    it.live("a cancel ends the tries and stops the parent, and the checkout stays", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              let tries = 0;
              const failed = yield* Deferred.make<void>();
              const place = Effect.suspend(() => {
                tries++;
                return Effect.fail(unreachable);
              });
              const reattachment = yield* lifecycle
                .prepare(reattaching(), place, {
                  limit: Option.none(),
                  onRetry: () => Effect.asVoid(Deferred.succeed(failed, undefined)),
                })
                .pipe(Effect.scoped, Effect.exit, Effect.forkChild);
              yield* Deferred.await(failed);
              yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
              const ended = yield* Fiber.join(reattachment);
              assert.isTrue(Exit.isFailure(ended));
              assert.strictEqual(tries, 1);
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
              yield* expectPath(placeFor(request).form.layout.worktree, true);
            }),
          );
        }),
      ),
    );

    it.live("reattaches once a worker that couldn't be reached or run containers recovers", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const failures: Array<ExecutorError> = [unreachable, containerRuntimeDown];
              const place = Effect.suspend((): Effect.Effect<AttemptPlace, ExecutorError> => {
                const failure = failures.shift();
                return failure === undefined
                  ? Effect.succeed(placeFor(request))
                  : Effect.fail(failure);
              });
              const prepared = yield* lifecycle.prepare(reattaching(), place);
              const completed = yield* prepared.launch(recordingSink().sink);
              assert.strictEqual(completed.result.message, `Completed: ${request.task}`);
            }),
          );
        }),
      ),
    );

    it.live("logs only the Attempt's ID and worker, the error of a failed try, and the limit", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          const logged: Array<unknown> = [];
          yield* inProcess(stand, { storage }, ({ lifecycle }) =>
            Effect.gen(function* () {
              const failed = yield* Deferred.make<void>();
              const retry = yield* retryFor(7, () =>
                Effect.asVoid(Deferred.succeed(failed, undefined)),
              );
              const failing = yield* lifecycle
                .prepare(reattaching(), unreachable, retry)
                .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
              yield* Deferred.await(failed);
              yield* TestClock.adjust("7 minutes");
              yield* Fiber.join(failing);
            }).pipe(Effect.provide(TestClock.layer())),
          ).pipe(
            Effect.withLogger(
              Logger.make<unknown, void>(({ message }) => {
                if (Array.isArray(message)) logged.push(...message.slice(1));
              }),
            ),
          );
          const failure = {
            attemptId: ATTEMPT_ID,
            worker: request.worker,
            errorTag: "ExecutorOperationError",
            message: unreachable.message,
          };
          const failures = logged.filter((fields) => Predicate.hasProperty(fields, "errorTag"));
          const expected: ReadonlyArray<unknown> = [
            { ...failure, retry: 1, delay: Duration.seconds(1) },
            { ...failure, maxReattachMinutes: 7 },
          ];
          assert.deepStrictEqual([failures[0], failures.at(-1)], expected);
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
              const failed = yield* Queue.unbounded<void>();
              const retry = yield* retryFor(1, () => Effect.asVoid(Queue.offer(failed, undefined)));
              const failing = yield* lifecycle
                .prepare(reattaching(), Effect.succeed(place), retry)
                .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
              yield* Queue.take(failed);
              yield* TestClock.adjust("1 second");
              yield* Queue.take(failed);
              yield* TestClock.adjust("1 minute");
              const error = yield* Fiber.join(failing);
              assert.include(error.message, "node exited with code 3");
              const disposals = events.filter((event) => event.startsWith("dispose"));
              assert.isAbove(disposals.length, 1);
              // The limit can interrupt a last try before it takes over the checkout.
              for (const disposal of disposals) assert.include(disposal, "dispose Kept(");
              const access = events.filter((event) => event.startsWith("access"));
              assert.isAbove(access.length, 2);
              assert.deepStrictEqual(
                access,
                access.map((_, index) => (index % 2 === 0 ? "access" : "access released")),
                "each try releases its access before the next one",
              );
              yield* expectPath(`${worktree}/work.txt`, true);
              const salvage = yield* originRef(stand, request.salvageRef);
              assert.isTrue(
                Option.isNone(salvage),
                "the engine's recovery salvages and records it",
              );
              yield* lifecycle.isLive(ATTEMPT_ID).pipe(Effect.map((live) => assert.isFalse(live)));
            }).pipe(Effect.provide(TestClock.layer())),
          );
        }),
      ),
    );

    it.live("removes a clean checkout and stops the parent when no launch follows", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* inProcess(stand, { storage }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const place = placeFor(request);
              yield* lifecycle.prepare(reattaching(), Effect.succeed(place)).pipe(Effect.scoped);
              yield* expectPath(place.form.layout.worktree, false);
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
