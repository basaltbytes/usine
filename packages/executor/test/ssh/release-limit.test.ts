// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { type StubParent, StubStorage } from "@usine/durable/testing";
import { Clock, Deferred, Duration, Effect, Fiber, Layer } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { CheckoutRequest, CodeHost, Executor } from "../../src/executor.ts";
import { reattaching } from "../checkout/support.ts";
import { aloneOnItem, fails, fakeMachine, mintingProvider, request, runtime } from "./support.ts";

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

/**
 * Forks `server` with a simulated clock whose sleep of zero yields, as the live clock's does. The
 * `TestClock` returns from it at once, which hides a command that starts before the sleep ends.
 */
const forkServer = <A, E, R>(server: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const yielding: Clock.Clock = {
      ...clock,
      sleep: (duration) =>
        Duration.toMillis(duration) <= 0 ? Effect.yieldNow : clock.sleep(duration),
    };
    return yield* server.pipe(
      Effect.provideService(Clock.Clock, yielding),
      Effect.forkChild({ startImmediately: true }),
    );
  });

/**
 * Asserts that interrupting `running`, as a stopping server does, takes 20 seconds, and that no
 * command starts on `machine` after them.
 */
const stopsAtTheLimit = Effect.fn("test.stopsAtTheLimit")(function* (
  machine: ReturnType<typeof fakeMachine>,
  running: Fiber.Fiber<unknown, unknown>,
) {
  const stop = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true });
  yield* TestClock.adjust("19 seconds");
  assert.isUndefined(stop.pollUnsafe(), "the release waits for the worker until its limit");
  const started = machine.state.calls.length;
  yield* TestClock.adjust("1 second");
  assert.isDefined(stop.pollUnsafe(), "the release waits for the worker after its limit");
  assert.deepStrictEqual(
    machine.state.calls.slice(started).map(({ line }) => line),
    [],
    "a command starts after the limit",
  );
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
      }).pipe(Effect.provide(runtime(machine, mintingProvider(), parent, storage)), forkServer);
      yield* started;
      machine.state.stalled = true;
      yield* stopsAtTheLimit(machine, running);

      machine.state.stalled = false;
      yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* executor.prepare(reattaching(request));
        yield* executor.prepare(reattaching(second));
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider(), parent, storage)));
    });
  });

  it.effect("gives a later command only the time that an earlier one left", () => {
    const { machine, parent, started } = working(1);
    let slow = false;
    let received = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.tap(machine.spawner.spawn(command), () => {
        if (!slow) return Effect.void;
        received += 1;
        return received === 1 ? Effect.sleep("12 seconds") : Effect.never;
      }),
    );
    const slowing = {
      ...machine,
      layer: Layer.merge(
        machine.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    };
    return Effect.gen(function* () {
      const running = yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* (yield* executor.prepare(request)).launch(sink);
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(slowing, mintingProvider(), parent)),
        forkServer,
      );
      yield* started;
      slow = true;
      yield* stopsAtTheLimit(machine, running);
      assert.strictEqual(received, 2, "the limit ends the second command");
    });
  });

  it.effect("doesn't wait for the renewal of a credential that the worker never confirms", () => {
    const { machine, parent, started } = working(1);
    return Effect.gen(function* () {
      const credentials = mintingProvider(10 * 60_000);
      const running = yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* (yield* executor.prepare(request)).launch(sink);
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, credentials, parent)), forkServer);
      yield* started;
      machine.state.stalled = true;
      yield* TestClock.adjust("6 minutes");
      assert.lengthOf(credentials.minted, 2, "the renewed credential is being written");
      yield* stopsAtTheLimit(machine, running);
    });
  });

  it.effect.each([
    "writes its credential",
    "starts its container",
    "waits for its launch",
  ] as const)("ends a reattachment that %s", (step) => {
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
        forkServer,
      );
      yield* started;
      yield* Fiber.interrupt(earlier);

      if (step === "starts its container") machine.state.beforeContainerRun = Effect.asVoid(stall);
      const provider = step === "writes its credential" ? stallingCredentials : credentials;
      const running = yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* executor.prepare(reattaching(request));
        yield* stall;
        return yield* Effect.never;
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(machine, provider, parent, storage)),
        forkServer,
      );
      yield* Deferred.await(reached);
      yield* stopsAtTheLimit(machine, running);
    });
  });

  it.effect("doesn't limit the cleanup of an attempt that failed by itself", () => {
    const machine = fakeMachine();
    machine.state.docker = "running";
    const failed = Deferred.makeUnsafe<void>();
    // Nothing is collected from a failed parent, so its cleanup is the first to wait.
    const parent: StubParent = (context) =>
      Effect.suspend(() => {
        machine.state.stalled = true;
        return Deferred.succeed(failed, undefined);
      }).pipe(Effect.andThen(fails(context)));
    return Effect.gen(function* () {
      const running = yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* (yield* executor.prepare(request)).launch(sink);
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(machine, mintingProvider(), parent)),
        Effect.flip,
        forkServer,
      );
      yield* Deferred.await(failed);
      yield* TestClock.adjust("21 seconds");
      assert.isUndefined(running.pollUnsafe(), "the cleanup stops waiting for the worker");

      machine.state.stalled = false;
      yield* TestClock.adjust("10 minutes");
      const failure = yield* Fiber.join(running);
      assert.strictEqual(failure._tag, "InfraFailure");
    });
  });
});
