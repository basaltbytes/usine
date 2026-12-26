import { RemoteShell } from "@usine/agents/child-host";
import { AttemptId } from "@usine/core/attempt";
import { InstanceId } from "@usine/core/instance";
import { safeSegment } from "@usine/core/repository";
import {
  ContainerCpus,
  ContainerImage,
  ContainerLimits,
  ContainerMemoryMib,
  ContainerPids,
  ContainerScratchMib,
} from "@usine/core/worker";
import { Effect, FileSystem } from "effect";
import { fileURLToPath } from "node:url";
import type { AttemptContainer, ContainerSettings } from "../../../src/remote/container.ts";
import { containersFor } from "../../../src/remote/container.ts";
import { remoteCommandsFor } from "../../../src/remote/commands.ts";
import type { ContainerRuntime } from "../../../src/remote/runtime.ts";
import { readStore } from "../../../src/remote/store.ts";
import type { ContainerScope } from "../../../src/remote/temporary-directory.ts";
import { temporaryDirectoryOf } from "../fake-containers.ts";
import { ADDRESS, INSTANCE_ID } from "../support.ts";

export const INSTANCE = "temporary-directory-test";
/** The ID of another instance folder with the same GitHub App on the same machine. */
export const OTHER_INSTANCE_ID = InstanceId.make("5d0c9a1e-2f4b-4e8a-b7c6-3a9d1e0f2b8c");

/** Returns a shell that runs the real scripts on this machine, with `environment`. */
export const localShell = (environment: Readonly<Record<string, string>>) =>
  RemoteShell.make({
    ssh: {
      command: fileURLToPath(
        new URL("../../../../agents/test/fixtures/ssh-shim.sh", import.meta.url),
      ),
      args: [],
    },
    sshEnvironment: environment,
    destination: "worker",
  });

/**
 * Returns the container operations on `shell` for a Worker directory in `directory`, by a process
 * whose GitHub App is `instance`, and which detected the store that `runtime` reaches now.
 */
export const localContainers = Effect.fnUntraced(function* (
  shell: RemoteShell,
  directory: string,
  runtime: ContainerRuntime,
  image: ContainerImage,
  instance = INSTANCE,
) {
  const fs = yield* FileSystem.FileSystem;
  const commands = yield* remoteCommandsFor;
  const containers = yield* containersFor(commands);
  const scope: ContainerScope = {
    instance,
    instanceId: INSTANCE_ID,
    runtime,
    store: yield* readStore(commands, "preflight", shell, runtime),
  };
  const workerDirectory = `${directory}/workers/${ADDRESS.name}`;
  const nameOf = (id: string) => `usine-tmp-test-${safeSegment(id)}`;
  const pathOf = (id: string, instanceId = INSTANCE_ID) =>
    temporaryDirectoryOf(workerDirectory, { ...scope, instanceId }, id);
  const settingsOf = (process: string, instanceId: InstanceId): ContainerSettings => ({
    ...scope,
    process,
    hosts: {},
    image,
    limits: ContainerLimits.make({
      cpus: ContainerCpus.make(1),
      memoryMib: ContainerMemoryMib.make(512),
      pids: ContainerPids.make(128),
    }),
    shmSizeMib: ContainerScratchMib.make(256),
    instanceId,
  });
  /** Starts the container `name` of a preflight for `process`. */
  const startPreflight = (name: string, process: string) =>
    containers.start("preflight", shell, {
      _tag: "Preflight",
      name,
      settings: settingsOf(process, INSTANCE_ID),
      worker: ADDRESS.name,
      workerDirectory,
      logins: [],
      environment: {},
    });
  /** Starts the container of the Attempt `id` for `process`, with an empty checkout. */
  const start = Effect.fnUntraced(function* (
    id: string,
    process = "earlier",
    instanceId = INSTANCE_ID,
  ) {
    const worktree = `${workerDirectory}/attempts/${safeSegment(id)}`;
    yield* fs.makeDirectory(worktree, { recursive: true });
    const spec: AttemptContainer = {
      _tag: "Attempt",
      name: nameOf(id),
      settings: settingsOf(process, instanceId),
      worker: ADDRESS.name,
      attemptId: AttemptId.make(id),
      workerDirectory,
      worktree,
      readOnly: [],
      writable: [],
      logins: [],
      environment: {},
      secrets: {},
    };
    return yield* containers.start("prepare", shell, spec);
  });
  /** Runs the sweep of `INSTANCE_ID` by `process`. */
  const sweep = (process: string) =>
    containers
      .sweep(shell, scope, ADDRESS.name, workerDirectory, new Set([process]))
      .pipe(Effect.map(({ removed }) => removed));
  return {
    commands,
    containers,
    scope,
    workerDirectory,
    nameOf,
    pathOf,
    start,
    startPreflight,
    sweep,
  };
});
