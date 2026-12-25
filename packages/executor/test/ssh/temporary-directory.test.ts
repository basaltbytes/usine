// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { type RemoteHost, RemoteShell } from "@usine/agents/child-host";
import { AttemptId } from "@usine/core/attempt";
import { safeSegment } from "@usine/core/repository";
import {
  ContainerCpus,
  ContainerImage,
  ContainerLimits,
  ContainerMemoryMib,
  ContainerPids,
  ContainerScratchMib,
} from "@usine/core/worker";
import { completes, type StubParent } from "@usine/durable/testing";
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import { env, getgid, getuid } from "node:process";
import { fileURLToPath } from "node:url";
import { Executor } from "../../src/executor.ts";
import {
  attemptTemporaryDirectory,
  containersFor,
  type ContainerSettings,
} from "../../src/remote/container.ts";
import { remoteCommandsFor } from "../../src/remote/commands.ts";
import { ContainerRuntime } from "../../src/remote/runtime.ts";
import {
  ADDRESS,
  aloneOnItem,
  fakeContainerId,
  fakeMachine,
  INSTANCE,
  INSTANCE_ID,
  mintingProvider,
  request,
  runtime as executorRuntime,
  WORKER,
  WORKER_ROOT,
} from "./support.ts";

/** The container runtime that the supervisor sandbox's suite runs on too. CI sets it. */
const configured = Schema.decodeUnknownOption(ContainerRuntime)(env.USINE_SANDBOX_TEST_RUNTIME);
const runtime = Option.getOrElse(configured, (): ContainerRuntime => "docker");
const BASE_IMAGE = env.USINE_SANDBOX_TEST_IMAGE ?? "docker.io/library/node:22-slim";
const IMAGE = ContainerImage.make("localhost/usine-temporary-directory-test:latest");

const MIB = 1024 ** 2;

/**
 * Writes 100 MiB to the file `$1`, then prints the container's `memory.current` before and after.
 * The write of a file on disk also fills the page cache, which `memory.current` counts and the
 * kernel frees when it needs memory, so `nocache` frees it first. It frees nothing of a RAM disk.
 */
const MEASURE_SCRIPT = String.raw`
set -e
cat /sys/fs/cgroup/memory.current
dd if=/dev/zero of="$1" bs=1M count=100 conv=fsync 2>/dev/null
dd if="$1" iflag=nocache count=0 2>/dev/null
cat /sys/fs/cgroup/memory.current
`.trim();

/** Leaves a directory without write permission in `/tmp`, as a Go module cache does. */
const LEAVE_READ_ONLY_SCRIPT =
  "mkdir -p /tmp/cache/module && touch /tmp/cache/module/file && chmod 0555 /tmp/cache/module";

describe("an attempt container's /tmp", () => {
  const CONTAINER = "usine-remote-run_execute_1";
  const DIRECTORY = `${WORKER_ROOT}/container-tmp/${INSTANCE_ID}/remote-run_execute_1`;
  const sink = {
    append: () => Effect.void,
    salvage: () => Effect.void,
    comments: () => Effect.void,
    outOfMemory: () => Effect.void,
    transcript: Effect.succeed([]),
    windows: aloneOnItem(),
  };
  const dockerMachine = () => {
    const machine = fakeMachine();
    machine.state.docker = "running";
    return machine;
  };

  it.effect("exists while the Attempt runs and is gone after it ends", () => {
    const machine = dockerMachine();
    let running: ReadonlyArray<string> = [];
    const parent: StubParent = (context) => {
      running = [...machine.state.temporaryDirectories];
      return completes(context);
    };
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.prepare(request).pipe(
        Effect.flatMap((prepared) => prepared.launch(sink)),
        Effect.scoped,
      );
      assert.deepStrictEqual(running, [DIRECTORY]);
      assert.deepStrictEqual([...machine.state.temporaryDirectories], []);
    }).pipe(Effect.scoped, Effect.provide(executorRuntime(machine, mintingProvider(), parent)));
  });

  it.effect(
    "goes with the containers of an earlier process, or alone if its container is gone, but stays for another instance",
    () => {
      const machine = dockerMachine();
      const otherInstance = "5d0c9a1e-2f4b-4e8a-b7c6-3a9d1e0f2b8c";
      const crashedIn = (worker: string, instanceId: string) =>
        `${ADDRESS.root}/workers/${worker}/container-tmp/${instanceId}/crashed`;
      for (const [name, worker, instanceId] of [
        ["usine-crashed", WORKER, INSTANCE_ID],
        ["usine-of-a-removed-worker", "eu-gone", INSTANCE_ID],
        ["usine-of-another-instance", WORKER, otherInstance],
      ] as const) {
        const directory = crashedIn(worker, instanceId);
        machine.state.temporaryDirectories.add(directory);
        machine.state.containers.set(name, {
          id: fakeContainerId((machine.state.containersCreated += 1)),
          args: [],
          labels: new Map([
            ["dev.usine.instance", INSTANCE],
            ["dev.usine.instance-id", instanceId],
            ["dev.usine.worker", worker],
            ["dev.usine.temporary-directory", directory],
          ]),
          environment: "",
          running: true,
          initKilledForMemory: true,
          oomKills: 0,
        });
      }
      // The earlier process stopped before it started the container or after it removed it.
      machine.state.temporaryDirectories.add(
        `${WORKER_ROOT}/container-tmp/${INSTANCE_ID}/without-container`,
      );
      return Effect.gen(function* () {
        yield* (yield* Executor).prepare(request);
        assert.sameMembers(
          [...machine.state.temporaryDirectories],
          [crashedIn(WORKER, otherInstance), DIRECTORY],
        );
      }).pipe(Effect.scoped, Effect.provide(executorRuntime(machine, mintingProvider())));
    },
  );

  it.effect("stays with a container that can't be removed, and goes with it in a recovery", () => {
    const machine = dockerMachine();
    const started = Deferred.makeUnsafe<void>();
    const working: StubParent = () =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
    return Effect.gen(function* () {
      const executor = yield* Executor;
      machine.state.containerRemovalFails = true;
      // The interruption keeps the checkout for the recovery.
      yield* Effect.gen(function* () {
        const prepared = yield* executor.prepare(request);
        const launch = yield* prepared.launch(sink).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(launch);
      }).pipe(Effect.scoped);
      assert.deepStrictEqual([...machine.state.containers.keys()], [CONTAINER]);
      assert.deepStrictEqual([...machine.state.temporaryDirectories], [DIRECTORY]);
      machine.state.containerRemovalFails = false;
      yield* executor.recover(
        {
          attemptId: request.attemptId,
          repository: request.repository,
          worker: WORKER,
          ref: request.salvageRef,
          permissions: "write",
          succeeded: true,
          open: false,
          rejected: Option.none(),
        },
        sink,
        Effect.succeed(request.commitAuthor),
      );
      assert.strictEqual(machine.state.containers.size, 0);
      assert.strictEqual(machine.state.temporaryDirectories.size, 0);
    }).pipe(Effect.scoped, Effect.provide(executorRuntime(machine, mintingProvider(), working)));
  });
});

describe.skipIf(Option.isNone(configured))("an attempt container's /tmp on a real runtime", () => {
  it.live(
    "is on disk, runs programs, starts empty, and goes with the container on each removal path",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Outside the system's temporary directory, which can be a RAM disk.
        const directory = yield* fs.makeTempDirectoryScoped({
          directory: homedir(),
          prefix: "usine-attempt-tmp-",
        });
        // The attempt image runs until it's removed, as the SSH user's ID.
        yield* fs.writeFileString(
          `${directory}/Dockerfile`,
          `FROM ${BASE_IMAGE}\nUSER ${getuid?.()}:${getgid?.()}\nENTRYPOINT []\nCMD ["sleep", "infinity"]\n`,
        );
        const built = yield* spawner.exitCode(
          ChildProcess.make(runtime, ["build", "--quiet", "--tag", IMAGE, directory]),
        );
        assert.strictEqual(built, 0);

        const shell = RemoteShell.make({
          ssh: {
            command: fileURLToPath(
              new URL("../../../agents/test/fixtures/ssh-shim.sh", import.meta.url),
            ),
            args: [],
          },
          sshEnvironment: { PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: homedir() },
          destination: "worker",
        });
        const commands = yield* remoteCommandsFor;
        const containers = containersFor(commands);
        const workerDirectory = `${directory}/worker`;
        const settings: ContainerSettings = {
          process: "earlier",
          runtime,
          hosts: {},
          image: IMAGE,
          limits: ContainerLimits.make({
            cpus: ContainerCpus.make(1),
            memoryMib: ContainerMemoryMib.make(512),
            pids: ContainerPids.make(128),
          }),
          shmSizeMib: ContainerScratchMib.make(256),
          instance: "temporary-directory-test",
          instanceId: INSTANCE_ID,
        };
        const nameOf = (id: string) => `usine-tmp-test-${safeSegment(id)}`;
        const pathOf = (id: string) =>
          attemptTemporaryDirectory(workerDirectory, INSTANCE_ID, AttemptId.make(id));
        const start = (id: string) =>
          containers.start("prepare", shell, {
            name: nameOf(id),
            settings,
            worker: ADDRESS.name,
            attemptId: Option.some(AttemptId.make(id)),
            checkout: Option.none(),
            temporaryDirectory: Option.some(pathOf(id)),
            readOnly: [],
            writable: [],
            logins: [],
            environment: {},
            secrets: {},
          });
        const run = (host: RemoteHost, script: string, ...args: ReadonlyArray<string>) =>
          commands.run("prepare", host, "sh", ["-c", script, "sh", ...args]);
        const growth = (host: RemoteHost, file: string) =>
          run(host, MEASURE_SCRIPT, file).pipe(
            Effect.map((output) => {
              const [before, after] = output.trim().split("\n").map(Number);
              assert(before !== undefined && after !== undefined);
              return (after - before) / MIB;
            }),
          );

        const first = "run/execute/1";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* start(first);
            const onDisk = yield* growth(host, "/tmp/file");
            assert.isBelow(onDisk, 20, "a file in /tmp doesn't stay in memory");
            const inMemory = yield* growth(host, "/dev/shm/file");
            assert.isAbove(inMemory, 90, "a file in /dev/shm stays in memory");
            const program = yield* run(host, "cp /bin/echo /tmp/program && /tmp/program ran");
            assert.strictEqual(program.trim(), "ran");
            const mode = yield* run(host, "stat -c %a /tmp");
            assert.strictEqual(mode.trim(), "1777");
            yield* run(host, LEAVE_READ_ONLY_SCRIPT);
          }),
        );
        const afterEnd = yield* fs.exists(pathOf(first));
        assert.isFalse(afterEnd, "the end of the Attempt removes the directory");

        const second = "run/execute/2";
        yield* Effect.scoped(
          Effect.gen(function* () {
            // A restart of the same Attempt replaces the container and its files.
            yield* fs.makeDirectory(`${pathOf(second)}/stale`, { recursive: true });
            const host = yield* start(second);
            const listed = yield* run(host, "ls -A /tmp");
            assert.strictEqual(listed, "", "/tmp is empty when an Attempt starts");
            yield* run(host, LEAVE_READ_ONLY_SCRIPT);
            yield* containers.remove(shell, nameOf(second), runtime, Option.some(pathOf(second)));
            const afterRemoval = yield* fs.exists(pathOf(second));
            assert.isFalse(afterRemoval, "a recovery's removal removes the directory");
          }),
        );

        const third = "run/execute/3";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* start(third);
            yield* run(host, LEAVE_READ_ONLY_SCRIPT);
            yield* fs.makeDirectory(pathOf("without/container/1"));
            const sweep = (process: string) =>
              containers.sweep(
                shell,
                settings.instance,
                INSTANCE_ID,
                ADDRESS.name,
                workerDirectory,
                new Set([process]),
                runtime,
              );
            yield* sweep(settings.process);
            const kept = yield* fs.readDirectory(`${pathOf(third)}/..`);
            assert.deepStrictEqual(kept, [safeSegment(third)], "a sweep keeps a used directory");
            const removed = yield* sweep("later");
            assert.deepStrictEqual(removed, [nameOf(third)]);
            const afterSweep = yield* fs.exists(pathOf(third));
            assert.isFalse(afterSweep, "a later process's sweep removes the directory");
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        Effect.timeout("170 seconds"),
      ),
    180_000,
  );
});
