// @module-tag timing
import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Option, PlatformError, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { LocalProcess } from "../../src/child-host/child-host.ts";
import { sdkProcessSpawner } from "../../src/child-host/sdk.ts";
import { ChildSessionLifecycle } from "../../src/runtime.ts";

/**
 * A process spawner whose single spawn starts, or fails with `PlatformError`, once `gate` opens.
 * Stopping the process runs `kill`.
 */
const gatedSpawner = (
  gate: Deferred.Deferred<boolean>,
  kill: ChildProcessSpawner.ChildProcessHandle["kill"] = () => Effect.void,
) =>
  ChildProcessSpawner.make(() =>
    Deferred.await(gate).pipe(
      Effect.flatMap((starts) =>
        starts
          ? Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(4242),
                exitCode: Effect.never,
                isRunning: Effect.succeed(true),
                kill,
                stdin: Sink.drain,
                stdout: Stream.never,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              }),
            )
          : Effect.fail(
              PlatformError.badArgument({
                module: "test",
                method: "spawn",
                description: "the process failed to start",
              }),
            ),
      ),
    ),
  );

for (const starts of [true, false])
  it.live(
    `acknowledges output only once the SDK process ${starts ? "starts" : "fails to start"}`,
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<boolean>();
        const owner = yield* sdkProcessSpawner({
          host: LocalProcess.make(),
          cwd: "/worktree",
          environment: {},
          sessionId: Option.none(),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, gatedSpawner(gate)));
        yield* owner.acknowledge(0);
        const beforeSpawn = yield* Effect.forkChild(owner.acknowledge(5));
        yield* Effect.sleep("20 millis");
        assert.strictEqual(beforeSpawn.pollUnsafe(), undefined);
        const process = owner.spawn({
          command: "claude",
          args: [],
          env: {},
          signal: yield* Effect.abortSignal,
        });
        process.on("error", () => {});
        process.stdout.on("error", () => {});
        yield* Effect.sleep("20 millis");
        assert.strictEqual(beforeSpawn.pollUnsafe(), undefined);
        yield* Deferred.succeed(gate, starts);
        yield* Fiber.join(beforeSpawn).pipe(Effect.timeout("1 second"));
        yield* owner.acknowledge(5).pipe(Effect.timeout("1 second"));
      }).pipe(
        Effect.provideService(ChildSessionLifecycle, { isStopping: Effect.succeed(false) }),
        Effect.scoped,
      ),
  );

it.live("leaves the SDK process of a stopping session for recovery", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<boolean>();
    let kills = 0;
    const kill = () =>
      Effect.sync(() => {
        kills += 1;
      });
    yield* Effect.gen(function* () {
      const owner = yield* sdkProcessSpawner({
        host: LocalProcess.make(),
        cwd: "/worktree",
        environment: {},
        sessionId: Option.none(),
      });
      const child = owner.spawn({
        command: "claude",
        args: [],
        env: {},
        signal: yield* Effect.abortSignal,
      });
      yield* Deferred.succeed(gate, true);
      yield* owner.acknowledge(1);
      yield* Effect.sleep("20 millis");
      child.kill("SIGTERM");
      yield* Effect.sleep("20 millis");
      assert.strictEqual(kills, 0);
    }).pipe(
      Effect.scoped,
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, gatedSpawner(gate, kill)),
    );
  }).pipe(Effect.provideService(ChildSessionLifecycle, { isStopping: Effect.succeed(true) })),
);

it.live("stops the SDK process on request until its scope closes", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<boolean>();
    let kills = 0;
    const kill = () =>
      Effect.sync(() => {
        kills += 1;
      });
    const process = yield* Effect.gen(function* () {
      const owner = yield* sdkProcessSpawner({
        host: LocalProcess.make(),
        cwd: "/worktree",
        environment: {},
        sessionId: Option.none(),
      });
      const child = owner.spawn({
        command: "claude",
        args: [],
        env: {},
        signal: yield* Effect.abortSignal,
      });
      yield* Deferred.succeed(gate, true);
      yield* owner.acknowledge(1);
      yield* Effect.sleep("20 millis");
      child.kill("SIGTERM");
      yield* Effect.sleep("20 millis");
      assert.strictEqual(kills, 1);
      return child;
    }).pipe(
      Effect.scoped,
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, gatedSpawner(gate, kill)),
    );
    process.kill("SIGTERM");
    yield* Effect.sleep("20 millis");
    assert.strictEqual(kills, 1);
  }).pipe(Effect.provideService(ChildSessionLifecycle, { isStopping: Effect.succeed(false) })),
);
