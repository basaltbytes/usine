// @module-tag timing
import { assert, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { RepositoryName } from "@usine/core/repository";
import { WorkerRoot } from "@usine/core/worker";
import { completes, type StubParent, StubStorage } from "@usine/durable/testing";
import { Deferred, Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { CheckoutRequest, Executor } from "../../src/executor.ts";
import { isUnansweredCheck } from "../../src/check-limit.ts";
import { keptCheckoutRecovery } from "../../src/provision.ts";
import { reattaching } from "../checkout/support.ts";
import {
  ADDRESS,
  COMMIT_AUTHOR,
  aloneOnItem,
  executorLayer,
  fakeMachine,
  mintingProvider,
  noGateway,
  request,
  runtime,
  WORKER,
} from "./support.ts";

it.effect(
  "lists a fixed connection once and writes no connection records for finished attempts without checkouts",
  () => {
    const machine = fakeMachine();
    const written: Array<AttemptId> = [];
    const executor = executorLayer(machine, mintingProvider(), ADDRESS, undefined, undefined, {
      attemptConnections: {
        read: () => Effect.succeedNone,
        write: (id) => Effect.sync(() => void written.push(id)),
        remove: () => Effect.void,
      },
    }).pipe(Layer.provide(noGateway));
    return Effect.gen(function* () {
      const service = yield* Executor;
      let commands = 0;
      for (let index = 0; index < 400; index += 1) {
        yield* service.recover(
          {
            ...keptCheckoutRecovery(request),
            attemptId: AttemptId.make(`finished/run/${index}`),
            succeeded: true,
            open: false,
          },
          {
            salvage: () => Effect.die("no checkout"),
            comments: () => Effect.void,
            windows: aloneOnItem(),
          },
          Effect.die("no salvage author needed"),
        );
        if (index === 0) commands = machine.state.calls.length;
        assert.strictEqual(
          machine.state.calls.length,
          commands,
          "finished attempts add no remote commands",
        );
      }
      assert.deepStrictEqual(written, []);
    }).pipe(Effect.scoped, Effect.provide(executor));
  },
);

it.effect(
  "caches a failed fixed-connection listing while leaving its attempt connections untouched",
  () => {
    const machine = fakeMachine();
    machine.state.reachable = false;
    const removed: Array<AttemptId> = [];
    return Effect.gen(function* () {
      const executor = yield* Executor;
      let commands = 0;
      for (let index = 0; index < 2; index += 1) {
        const result = yield* executor
          .recover(
            {
              ...keptCheckoutRecovery(request),
              attemptId: AttemptId.make(`finished/${index}`),
              open: false,
              succeeded: true,
            },
            {
              salvage: () => Effect.die("no checkout"),
              comments: () => Effect.void,
              windows: aloneOnItem(),
            },
            Effect.die("no salvage author needed"),
          )
          .pipe(Effect.result);
        assert(result._tag === "Failure");
        if (index === 0) commands = machine.state.calls.length;
        assert.strictEqual(machine.state.calls.length, commands);
      }
      assert.deepStrictEqual(removed, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        executorLayer(machine, mintingProvider(), ADDRESS, undefined, undefined, {
          attemptConnections: {
            read: () => Effect.succeedSome(ADDRESS),
            write: () => Effect.die("saved connections need no write"),
            remove: (id) => Effect.sync(() => void removed.push(id)),
          },
        }).pipe(Layer.provide(noGateway)),
      ),
    );
  },
);

it.effect(
  "keeps the original connection across restart after failed runtime inspection with no checkout",
  () => {
    const machine = fakeMachine();
    machine.state.docker = "running";
    const records = new Map<AttemptId, typeof ADDRESS>();
    const layer = (address: typeof ADDRESS) =>
      executorLayer(machine, mintingProvider(), address, undefined, undefined, {
        attemptConnections: {
          read: (id) => Effect.sync(() => Option.fromNullishOr(records.get(id))),
          write: (id, connection) => Effect.sync(() => void records.set(id, connection)),
          remove: (id) => Effect.sync(() => void records.delete(id)),
        },
      }).pipe(Layer.provide(noGateway));
    const prepare = Effect.gen(function* () {
      const executor = yield* Executor;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* executor.prepare(request);
          machine.state.containerRemovalFails = true;
        }),
      );
      assert(
        records.has(request.attemptId),
        "the leftover container still needs its original connection",
      );
      assert.strictEqual(machine.state.containers.size, 1);
    });
    const recover = Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.recover(
        { ...keptCheckoutRecovery(request), succeeded: true, open: false },
        {
          salvage: () => Effect.die("no checkout"),
          comments: () => Effect.void,
          windows: aloneOnItem(),
        },
        Effect.die("no salvage author needed"),
      );
    });
    return Effect.gen(function* () {
      yield* prepare.pipe(Effect.scoped, Effect.provide(layer(ADDRESS)));
      machine.state.cacheExists = false;
      machine.state.containerRemovalFails = false;
      machine.state.docker = "unusable";
      const replacement = { ...ADDRESS, root: WorkerRoot.make("/replacement") };
      const result = yield* recover.pipe(
        Effect.scoped,
        Effect.provide(layer(replacement)),
        Effect.result,
      );
      assert.strictEqual(machine.state.containers.size, 1);
      assert.deepStrictEqual(records.get(request.attemptId), ADDRESS);
      assert.strictEqual(result._tag, "Failure");
      machine.state.containerRemovalFails = false;
      machine.state.docker = "running";
      yield* recover.pipe(Effect.scoped, Effect.provide(layer(replacement)));
      assert.strictEqual(machine.state.containers.size, 0);
      assert.strictEqual(records.size, 0, "successful recovery removes the original connection");
    });
  },
);

it.effect("recovers a checkout created after the startup listing in the same executor", () => {
  const machine = fakeMachine();
  return Effect.gen(function* () {
    const executor = yield* Executor;
    const sink = {
      salvage: () => Effect.void,
      comments: () => Effect.void,
      windows: aloneOnItem(),
    };
    yield* executor.recover(
      {
        ...keptCheckoutRecovery(request),
        attemptId: AttemptId.make("finished/before-start"),
        succeeded: true,
        open: false,
      },
      sink,
      Effect.succeed(COMMIT_AUTHOR),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* executor.prepare(request);
        machine.state.reachable = false;
      }),
    );
    machine.state.reachable = true;
    machine.state.salvage = "dirty";
    yield* executor.recover(keptCheckoutRecovery(request), sink, Effect.succeed(COMMIT_AUTHOR));
    assert.isTrue(machine.state.salvageCommitted, "the retained checkout is salvaged");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      executorLayer(machine, mintingProvider(), ADDRESS).pipe(Layer.provide(noGateway)),
    ),
  );
});

it.effect(
  "fails the recovery of a listed checkout whose inspection loses the connection, instead of finding it gone",
  () => {
    const machine = fakeMachine();
    machine.state.cacheExists = true;
    const sink = {
      salvage: () => Effect.die("no salvage without the checkout"),
      comments: () => Effect.void,
      windows: aloneOnItem(),
    };
    return Effect.gen(function* () {
      const executor = yield* Executor;
      // Lists the machine's checkouts, including the Attempt's.
      yield* executor.recover(
        {
          ...keptCheckoutRecovery(request),
          attemptId: AttemptId.make("finished/before-the-drop"),
          succeeded: true,
          open: false,
        },
        sink,
        Effect.die("no salvage author needed"),
      );
      machine.state.reachable = false;
      const result = yield* executor
        .recover(
          { ...keptCheckoutRecovery(request), succeeded: true, open: false },
          sink,
          Effect.succeed(COMMIT_AUTHOR),
        )
        .pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        executorLayer(machine, mintingProvider(), ADDRESS).pipe(Layer.provide(noGateway)),
      ),
    );
  },
);

const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: aloneOnItem(),
};

/**
 * Stops a process while the Attempt of `request` runs, which keeps its checkout, and leaves its
 * container on `machine`.
 */
const leaveContainer = (machine: ReturnType<typeof fakeMachine>, storage: StubStorage) => {
  const started = Deferred.makeUnsafe<void>();
  const working: StubParent = () =>
    Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
  return Effect.gen(function* () {
    const executor = yield* Executor;
    const launch = yield* (yield* executor.prepare(request)).launch(sink).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    machine.state.containerRemovalFails = true;
    yield* Fiber.interrupt(launch);
  }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider(), working, storage)));
};

it.effect(
  "reattaches once the containers an earlier process left can be removed, after a first removal failed",
  () => {
    const machine = fakeMachine();
    machine.state.docker = "running";
    const storage = new StubStorage();
    return Effect.gen(function* () {
      yield* leaveContainer(machine, storage);
      const left = [...machine.state.containers.values()].map(({ id }) => id);
      assert.lengthOf(left, 1);
      let failures = 0;
      yield* Effect.gen(function* () {
        const executor = yield* Executor;
        const prepared = yield* executor
          .prepare(reattaching(request), {
            limit: Option.none(),
            onRetry: () =>
              Effect.sync(() => {
                failures += 1;
                machine.state.containerRemovalFails = false;
              }),
          })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("1 hour");
        assert.isDefined(prepared.pollUnsafe(), "the Attempt still reconnects");
        yield* Fiber.join(prepared);
        assert.strictEqual(failures, 1);
        const running = [...machine.state.containers.values()].map(({ id }) => id);
        assert.lengthOf(running, 1);
        assert.notDeepEqual(running, left, "a new container replaces the one left");
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(machine, mintingProvider(), completes, storage)),
      );
    });
  },
);

it.effect(
  "starts new Attempts and reattaches on a worker that another Attempt's recovery found unreachable",
  () => {
    const machine = fakeMachine();
    machine.state.docker = "running";
    const storage = new StubStorage();
    return Effect.gen(function* () {
      yield* leaveContainer(machine, storage);
      machine.state.containerRemovalFails = false;
      yield* Effect.gen(function* () {
        const executor = yield* Executor;
        machine.state.reachable = false;
        const recovery = yield* executor
          .recover(
            {
              ...keptCheckoutRecovery(request),
              attemptId: AttemptId.make("closed-run/execute/1"),
              open: false,
            },
            sink,
            Effect.succeed(COMMIT_AUTHOR),
          )
          .pipe(Effect.result);
        assert.strictEqual(recovery._tag, "Failure");
        machine.state.reachable = true;
        yield* Effect.scoped(
          executor.prepare(
            CheckoutRequest.make({
              ...request,
              attemptId: AttemptId.make("new-run/execute/1"),
              repository: RepositoryName.make("acme/third"),
            }),
          ),
        );
        yield* Effect.scoped(executor.prepare(reattaching(request)));
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(machine, mintingProvider(), completes, storage)),
      );
    });
  },
);

it.effect("ends the check of a worker that accepts the connection and doesn't answer", () => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  machine.state.stalled = true;
  return Effect.gen(function* () {
    const executor = yield* Executor;
    const check = yield* executor
      .preflight(WORKER, [request.agent.brain], 1)
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("59 seconds");
    assert.isUndefined(check.pollUnsafe());
    yield* TestClock.adjust("1 second");
    const error = yield* Fiber.join(check);
    assert.strictEqual(error.message, "The check didn't answer within 60 seconds.");
    assert.isTrue(isUnansweredCheck(error));
  }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
});
