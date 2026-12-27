// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { type StubParent, StubStorage } from "@usine/durable/testing";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { CheckoutRequest, CodeHost, Executor } from "../../src/executor.ts";
import { reattaching } from "../checkout/support.ts";
import { aloneOnItem, fakeMachine, mintingProvider, request, runtime } from "./support.ts";

const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: aloneOnItem(),
};
const second = CheckoutRequest.make({
  ...request,
  attemptId: AttemptId.make("second-run/execute/1"),
});

/** Returns a machine with Docker, and a parent whose Attempts work until interrupted. */
const working = (attempts: number) => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  const started = Deferred.makeUnsafe<void>();
  let running = 0;
  const parent: StubParent = () =>
    Effect.suspend(() => {
      running += 1;
      return running === attempts ? Deferred.succeed(started, undefined) : Effect.void;
    }).pipe(Effect.andThen(Effect.never));
  return { machine, parent, started: Deferred.await(started) };
};

/** Asserts that interrupting `running`, as a stopping server does, takes 20 seconds. */
const stopsAtTheLimit = Effect.fn("test.stopsAtTheLimit")(function* (
  running: Fiber.Fiber<unknown, unknown>,
) {
  const stop = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true });
  yield* TestClock.adjust("19 seconds");
  assert.isUndefined(stop.pollUnsafe(), "the release waits for the worker until its limit");
  yield* TestClock.adjust("1 second");
  assert.isDefined(stop.pollUnsafe(), "the release waits for the worker after its limit");
});

describe("the stop of a server whose worker stopped answering", () => {
  it.effect("ends after one limit for all the attempts on the worker, which then reattach", () => {
    const { machine, parent, started } = working(2);
    const storage = new StubStorage();
    return Effect.gen(function* () {
      const running = yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* Effect.forEach(
          [request, second],
          (attempt) =>
            Effect.scoped(
              Effect.flatMap(executor.prepare(attempt), (prepared) => prepared.launch(sink)),
            ),
          { concurrency: "unbounded" },
        );
      }).pipe(
        Effect.provide(runtime(machine, mintingProvider(), parent, storage)),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* started;
      machine.state.stalled = true;
      yield* stopsAtTheLimit(running);

      machine.state.stalled = false;
      yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* executor.prepare(reattaching(request));
        yield* executor.prepare(reattaching(second));
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider(), parent, storage)));
    });
  });

  it.effect("doesn't wait for the renewal of a credential that the worker never confirms", () => {
    const { machine, parent, started } = working(1);
    return Effect.gen(function* () {
      const credentials = mintingProvider(10 * 60_000);
      const running = yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* (yield* executor.prepare(request)).launch(sink);
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(machine, credentials, parent)),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* started;
      machine.state.stalled = true;
      yield* TestClock.adjust("6 minutes");
      assert.lengthOf(credentials.minted, 2, "the renewed credential is being written");
      yield* stopsAtTheLimit(running);
    });
  });

  it.effect.each(["writes its credential", "starts its container"] as const)(
    "ends a reattachment that %s",
    (step) => {
      const { machine, parent, started } = working(1);
      const storage = new StubStorage();
      const reached = Deferred.makeUnsafe<void>();
      const stall = Effect.suspend(() => {
        machine.state.stalled = true;
        return Deferred.succeed(reached, undefined);
      });
      const credentials = mintingProvider();
      const stallingCredentials = {
        ...credentials,
        layer: Layer.effect(
          CodeHost,
          Effect.map(CodeHost, (host) => ({
            ...host,
            credential: (...issued: Parameters<typeof host.credential>) =>
              Effect.tap(host.credential(...issued), stall),
          })),
        ).pipe(Layer.provide(credentials.layer)),
      };
      return Effect.gen(function* () {
        const earlier = yield* Effect.gen(function* () {
          const executor = yield* Executor;
          yield* (yield* executor.prepare(request)).launch(sink);
        }).pipe(
          Effect.scoped,
          Effect.provide(runtime(machine, mintingProvider(), parent, storage)),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* started;
        yield* Fiber.interrupt(earlier);

        if (step === "starts its container")
          machine.state.beforeContainerRun = Effect.asVoid(stall);
        const provider = step === "writes its credential" ? stallingCredentials : credentials;
        const running = yield* Effect.gen(function* () {
          const executor = yield* Executor;
          yield* executor.prepare(reattaching(request));
        }).pipe(
          Effect.scoped,
          Effect.provide(runtime(machine, provider, parent, storage)),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(reached);
        yield* stopsAtTheLimit(running);
      });
    },
  );
});
