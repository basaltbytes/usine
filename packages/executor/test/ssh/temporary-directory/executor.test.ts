// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { InstanceId } from "@usine/core/instance";
import { RepositoryName } from "@usine/core/repository";
import { SshDestination } from "@usine/core/worker";
import { completes, type StubParent } from "@usine/durable/testing";
import { Deferred, Effect, Fiber, Option } from "effect";
import { CheckoutRequest, Executor } from "../../../src/executor.ts";
import { SshWorkers } from "../../../src/ssh/ssh.ts";
import { DOCKER_SCOPE } from "../docker-scope.ts";
import { temporaryDirectoryOf } from "../fake-containers.ts";
import {
  ADDRESS,
  aloneOnItem,
  fakeContainerId,
  fakeMachine,
  INSTANCE,
  INSTANCE_ID,
  mintingProvider,
  remoteWords,
  request,
  runtime as executorRuntime,
  WORKER,
  WORKER_ROOT,
} from "../support.ts";

describe("an attempt container's /tmp", () => {
  const CONTAINER = "usine-remote-run_execute_1";
  const DIRECTORY = temporaryDirectoryOf(WORKER_ROOT, DOCKER_SCOPE, request.attemptId);
  const sink = {
    append: () => Effect.void,
    salvage: () => Effect.void,
    comments: () => Effect.void,
    outOfMemory: () => Effect.void,
    transcript: Effect.succeed([]),
    windows: aloneOnItem(),
  };
  /** Reaches the worker's machine through another destination. */
  const OTHER_CONNECTION: typeof ADDRESS = {
    ...ADDRESS,
    machine: {
      _tag: "Fixed",
      tailnet: Option.none(),
      destination: SshDestination.make("other@203.0.113.7"),
    },
  };
  /** For another repository, since preparations of the same one wait for each other. */
  const otherRequest = CheckoutRequest.make({
    ...request,
    attemptId: AttemptId.make("remote-run/execute/2"),
    repository: RepositoryName.make("acme/other"),
  });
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
      const otherInstance = InstanceId.make("5d0c9a1e-2f4b-4e8a-b7c6-3a9d1e0f2b8c");
      const crashedIn = (worker: string, instanceId: InstanceId) =>
        temporaryDirectoryOf(
          `${ADDRESS.root}/workers/${worker}`,
          { ...DOCKER_SCOPE, instanceId },
          "crashed",
        );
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
            ["dev.usine.attempt", "crashed"],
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
        temporaryDirectoryOf(WORKER_ROOT, DOCKER_SCOPE, "without-container"),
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

  it.effect.each([
    { detected: "before the change", restarts: false },
    { detected: "after the change", restarts: true },
  ])(
    "stays in a recovery that reaches another Docker daemon, by a process that checked it $detected",
    ({ restarts }) => {
      const machine = dockerMachine();
      const started = Deferred.makeUnsafe<void>();
      const working: StubParent = () =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
      const process = executorRuntime(machine, mintingProvider(), working);
      const interrupted = Effect.gen(function* () {
        const prepared = yield* (yield* Executor).prepare(request);
        const launch = yield* prepared.launch(sink).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(launch);
      }).pipe(Effect.scoped);
      const recovered = Effect.gen(function* () {
        // The other daemon doesn't have the container, which still runs.
        machine.state.containers.clear();
        machine.state.containerRemovalFails = false;
        machine.state.containerStore = "daemon-2 /home/usine/docker overlay2";
        yield* (yield* Executor)
          .recover(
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
          )
          .pipe(Effect.exit);
        assert.deepStrictEqual([...machine.state.temporaryDirectories], [DIRECTORY]);
      });
      machine.state.containerRemovalFails = true;
      return restarts
        ? interrupted.pipe(
            Effect.scoped,
            Effect.provide(process),
            Effect.andThen(
              recovered.pipe(
                Effect.scoped,
                Effect.provide(executorRuntime(machine, mintingProvider(), working)),
              ),
            ),
          )
        : interrupted.pipe(Effect.andThen(recovered), Effect.scoped, Effect.provide(process));
    },
  );

  it.effect(
    "stays while its container starts, when a changed SSH connection sweeps the same machine",
    () => {
      const machine = dockerMachine();
      const starting = Deferred.makeUnsafe<void>();
      const proceed = Deferred.makeUnsafe<void>();
      machine.state.beforeContainerRun = Effect.suspend(() => {
        machine.state.beforeContainerRun = Effect.void;
        return Deferred.succeed(starting, undefined).pipe(Effect.andThen(Deferred.await(proceed)));
      });
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const first = yield* Effect.scoped(executor.prepare(request)).pipe(Effect.forkChild);
        yield* Deferred.await(starting);
        yield* (yield* SshWorkers).addWorker(OTHER_CONNECTION);
        yield* Effect.scoped(executor.prepare(otherRequest));
        assert.deepStrictEqual([...machine.state.temporaryDirectories], [DIRECTORY]);
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(first);
        assert.strictEqual(machine.state.temporaryDirectories.size, 0);
      }).pipe(Effect.scoped, Effect.provide(executorRuntime(machine, mintingProvider())));
    },
  );

  it.effect("goes in a sweep through a changed SSH connection after its Attempt ended", () => {
    const machine = dockerMachine();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      machine.state.temporaryRemovalFails = true;
      yield* Effect.scoped(executor.prepare(request));
      assert.deepStrictEqual([...machine.state.temporaryDirectories], [DIRECTORY]);
      machine.state.temporaryRemovalFails = false;
      yield* (yield* SshWorkers).addWorker(OTHER_CONNECTION);
      yield* Effect.scoped(executor.prepare(otherRequest));
      assert.strictEqual(machine.state.temporaryDirectories.size, 0);
    }).pipe(Effect.scoped, Effect.provide(executorRuntime(machine, mintingProvider())));
  });

  it.effect("is a directory of its own in the container of a preflight", () => {
    const machine = dockerMachine();
    return Effect.gen(function* () {
      yield* (yield* Executor).preflight(WORKER, [request.agent.brain], 1);
      const run = machine.state.calls
        .map(({ line }) => remoteWords(line))
        .find(
          (words) =>
            words[1] === "run" && words.some((word) => word.startsWith("usine-preflight-")),
        );
      assert(run !== undefined);
      const name = run[run.indexOf("--name") + 1] ?? "";
      const directory = temporaryDirectoryOf(WORKER_ROOT, DOCKER_SCOPE, name);
      const mounts = run.filter((word) => word.includes('"destination=/tmp"'));
      assert.lengthOf(mounts, 1);
      assert.include(mounts[0], `upperdir=${directory}/files,`);
      assert.notInclude(run, "--tmpfs");
      assert.include(run, `dev.usine.temporary-directory=${directory}`);
      assert.strictEqual(machine.state.temporaryDirectories.size, 0);
    }).pipe(Effect.scoped, Effect.provide(executorRuntime(machine, mintingProvider())));
  });

  it.effect(
    "stays with a preflight's container that can't be removed, when an Attempt starts",
    () => {
      const machine = dockerMachine();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        machine.state.containerRemovalFails = true;
        yield* executor.preflight(WORKER, [request.agent.brain], 1);
        machine.state.containerRemovalFails = false;
        const [name = ""] = machine.state.containers.keys();
        assert.match(name, /^usine-preflight-/u);
        yield* Effect.scoped(executor.prepare(request));
        assert.isTrue(machine.state.containers.get(name)?.running);
        assert.deepStrictEqual(
          [...machine.state.temporaryDirectories],
          [temporaryDirectoryOf(WORKER_ROOT, DOCKER_SCOPE, name)],
        );
      }).pipe(Effect.scoped, Effect.provide(executorRuntime(machine, mintingProvider())));
    },
  );

  it.effect.each([
    { storage: "runs no programs", stdout: "noexec\n", exitCode: 0, message: "without noexec" },
    { storage: "can't be written", stdout: "", exitCode: 1, message: "Can't check the storage" },
    { storage: "check fails late", stdout: "exec\n", exitCode: 1, message: "Can't check" },
    { storage: "check says nothing", stdout: "", exitCode: 0, message: "Can't check the storage" },
  ])("is refused before an Attempt starts if its storage $storage", (entry) => {
    const machine = dockerMachine();
    machine.state.temporaryStorage = entry;
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const preflight = yield* executor
        .preflight(WORKER, [request.agent.brain], 1)
        .pipe(Effect.flip);
      const prepare = yield* Effect.scoped(executor.prepare(request)).pipe(Effect.flip);
      for (const error of [preflight, prepare]) {
        assert(error._tag === "WorkerCapabilityError");
        assert.strictEqual(error.capability, "container");
        assert.include(error.message, `${WORKER_ROOT}/container-tmp`);
        assert.include(error.message, entry.message);
      }
      assert.strictEqual(machine.state.containers.size, 0);
    }).pipe(Effect.scoped, Effect.provide(executorRuntime(machine, mintingProvider())));
  });
});
