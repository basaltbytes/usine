// @module-tag timing
import { jsonKey } from "@usine/core/json-key";
import { assert, it } from "@effect/vitest";
import { ContainerMemoryMib, ContainerScratchMib } from "@usine/core/worker";
import { Effect, Layer, Option } from "effect";
import { Executor } from "../../src/executor.ts";
import { DOCKER_SCOPE } from "./docker-scope.ts";
import { temporaryDirectoryOf } from "./fake-containers.ts";
import {
  ADDRESS,
  executorLayer,
  fakeMachine,
  mintingProvider,
  noGateway,
  request,
  WORKER_ROOT,
} from "./support.ts";

const cases = [
  { setting: "default", memory: 4096, shm: undefined, tmpfs: undefined, expected: 2048 },
  { setting: "tmpfs_size_mib", memory: 4096, shm: undefined, tmpfs: 768, expected: 768 },
  {
    setting: "shm_size_mib over tmpfs_size_mib",
    memory: 4096,
    shm: 512,
    tmpfs: 768,
    expected: 512,
  },
  { setting: "capped tmpfs_size_mib", memory: 256, shm: undefined, tmpfs: 8192, expected: 256 },
  { setting: "capped shm_size_mib", memory: 256, shm: 4096, tmpfs: undefined, expected: 256 },
  { setting: "capped default", memory: 256, shm: undefined, tmpfs: undefined, expected: 256 },
];

// The runtime doesn't change the limits, so the cases alternate between Docker and Podman.
it.effect.each([
  { runtime: "docker", ...cases[0]! },
  { runtime: "podman", ...cases[1]! },
  { runtime: "docker", ...cases[2]! },
  { runtime: "podman", ...cases[3]! },
  { runtime: "docker", ...cases[4]! },
  { runtime: "podman", ...cases[5]! },
] as const)(
  "creates $runtime containers with /tmp on disk and the $setting /dev/shm size",
  (entry) => {
    const machine = fakeMachine();
    if (entry.runtime === "docker") machine.state.docker = "running";
    else
      machine.state.podmanInfo = jsonKey({
        version: { Version: "5.4.2" },
        host: {
          security: { rootless: true },
          serviceIsRemote: false,
          cgroupVersion: "v2",
          cgroupManager: "systemd",
          cgroupControllers: ["cpu", "memory", "pids"],
          kernel: "6.12.43",
          ociRuntime: { name: "crun", version: "1.21" },
        },
      });
    const address = {
      ...ADDRESS,
      container: {
        ...ADDRESS.container,
        memoryMib: Option.some(ContainerMemoryMib.make(entry.memory)),
        shmSizeMib: Option.map(Option.fromUndefinedOr(entry.shm), ContainerScratchMib.make),
        tmpfsSizeMib: Option.map(Option.fromUndefinedOr(entry.tmpfs), ContainerScratchMib.make),
      },
    };
    return Effect.gen(function* () {
      yield* (yield* Executor).prepare(request);
      const container = [...machine.state.containers.values()][0];
      assert(container !== undefined);
      const { args, environment } = container;
      assert.strictEqual(args[args.indexOf("--shm-size") + 1], `${entry.expected}m`);
      const directory = temporaryDirectoryOf(
        WORKER_ROOT,
        { ...DOCKER_SCOPE, runtime: entry.runtime },
        request.attemptId,
      );
      assert.include(
        args,
        entry.runtime === "podman"
          ? `type=bind,"source=${directory}/files","destination=/tmp",exec,nosuid,nodev`
          : `type=volume,"destination=/tmp",volume-driver=local,volume-nocopy=true,volume-opt=type=overlay,volume-opt=device=overlay,"volume-opt=o=lowerdir=${directory}/lower,upperdir=${directory}/files,workdir=${directory}/work,nosuid,nodev"`,
      );
      assert.include(environment, "TMPDIR=/tmp\n");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        executorLayer(machine, mintingProvider(), address).pipe(Layer.provide(noGateway)),
      ),
    );
  },
);
