// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { Deferred, Duration, Effect, Fiber, FileSystem, Ref } from "effect";
import { instanceHandover, requestWait, SHUTDOWN_LIMIT, withdrawWait } from "../src/handover.ts";
import { instanceFiles, ProcessId } from "../src/instance/record.ts";

const pid = ProcessId.make(4242);

/**
 * A handover whose engine records its calls and drains once `finished` is done. `draining` is done
 * when the drain starts.
 */
const fixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* fileSystem.makeTempDirectoryScoped();
  const directory = InstanceDirectory.make(folder);
  const files = instanceFiles(directory);
  yield* fileSystem.makeDirectory(files.folder);
  const calls = yield* Ref.make<ReadonlyArray<string>>([]);
  const draining = yield* Deferred.make<void>();
  const finished = yield* Deferred.make<void>();
  const called = (name: string) => Ref.update(calls, (before) => [...before, name]);
  const handover = yield* instanceHandover({
    directory,
    pid,
    attemptLimit: Effect.succeed(Duration.infinity),
  });
  return {
    files,
    calls: Ref.get(calls),
    draining: Deferred.await(draining),
    finished,
    deadline: handover.deadline,
    work: handover.work(
      {
        drain: called("drain").pipe(
          Effect.andThen(Deferred.succeed(draining, undefined)),
          Effect.andThen(Deferred.await(finished)),
          Effect.andThen(called("drained")),
        ),
        handover: (meanwhile) => called("handover").pipe(Effect.andThen(meanwhile)),
      },
      {
        finish: (limit) =>
          called(`turns within ${Duration.format(Duration.fromInputUnsafe(limit))}`),
      },
    ),
  };
});

it.effect("hands over without waiting for the attempts, within its limit", () =>
  Effect.gen(function* () {
    const { files, calls, deadline, work } = yield* fixture;
    // A request that named an earlier process of this instance.
    yield* requestWait(files, ProcessId.make(4141));
    const limit = yield* deadline;
    assert.deepStrictEqual(limit, SHUTDOWN_LIMIT);
    yield* work;
    const made = yield* calls;
    assert.deepStrictEqual(made, ["handover", "turns within 2m"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("waits for the attempts after a request, and then hands over", () =>
  Effect.gen(function* () {
    const { files, calls, deadline, finished, work } = yield* fixture;
    yield* requestWait(files, pid);
    const limit = yield* deadline;
    assert.isFalse(Duration.isFinite(limit));
    yield* Deferred.succeed(finished, undefined);
    yield* work;
    const made = yield* calls;
    assert.deepStrictEqual(made, ["drain", "drained", "handover", "turns within 2m"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "stops waiting for the attempts once the request is withdrawn",
  () =>
    Effect.gen(function* () {
      const { files, calls, draining, work } = yield* fixture;
      yield* requestWait(files, pid);
      const working = yield* Effect.forkChild(work);
      // Until the drain starts, `work` might not have read the request yet.
      yield* draining;
      yield* withdrawWait(files, pid);
      yield* Fiber.join(working);
      const made = yield* calls;
      assert.deepStrictEqual(made, ["drain", "handover", "turns within 2m"]);
    }).pipe(Effect.scoped, Effect.timeout("15 seconds"), Effect.provide(NodeServices.layer)),
  20_000,
);
