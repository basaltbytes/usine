import { SupervisorUnavailable } from "@usine/agents/supervisor";
import type { ModelId } from "@usine/core/agent/brain";
import { type ContainerImage, SupervisorLimits } from "@usine/core/worker";
import { Effect, FileSystem } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { bindMount, mountField } from "../bind-mount.ts";
import { collectCommand } from "../child-command.ts";
import { CONTAINER_LIMITS_SCRIPT } from "../container-limits.ts";
import { runtimeOptions } from "../remote/runtime.ts";
import type { SandboxRuntime } from "./detect.ts";
import { connectRelay } from "./relay-channel.ts";
import type { ModelRoute } from "./route.ts";

/** The label whose value is the sandbox root of the orchestrator that started the container. */
const ROOT_LABEL = "usine.supervisor.root";

/** The label whose value is the conversation that the container runs a turn of. */
const CONVERSATION_LABEL = "usine.supervisor.conversation";

/** The user that the container's processes run as, so that files they write belong to this host user. */
const userOptions = ({ runtime, rootless }: SandboxRuntime): ReadonlyArray<string> => {
  const owner = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
  if (runtime === "podman") return [...runtimeOptions(runtime), "--user", owner];
  // Root in a rootless Docker container is the host user.
  return rootless ? ["--user", "0:0", "--env", "IS_SANDBOX=1"] : ["--user", owner];
};

/** The paths of one conversation, which are the same on the orchestrator and in its sandbox. */
export interface ConversationPaths {
  /**
   * In the sandbox: an in-memory filesystem of `conversation_size_mib` that holds `home` and the
   * PID files of the session's processes.
   */
  readonly root: string;
  /** In the sandbox: the harness's home directory, with its saved sessions. */
  readonly home: string;
  /**
   * On the orchestrator, mounted read-only in the sandbox: the session's working directory, with
   * one source directory per repository.
   */
  readonly workspace: string;
}

export const conversationPaths = (root: string): ConversationPaths => ({
  root,
  home: `${root}/home`,
  workspace: `${root}/workspace`,
});

/** The arguments of `<runtime> run` that start a sandbox with `main` as its Node.js arguments. */
export const containerArguments = (options: {
  readonly name: string;
  readonly root: string;
  readonly conversation: string;
  readonly runtime: SandboxRuntime;
  readonly image: ContainerImage;
  readonly paths: ConversationPaths;
  readonly limits: SupervisorLimits;
  readonly mounts: ReadonlyArray<string>;
  readonly main: ReadonlyArray<string>;
}): ReadonlyArray<string> => {
  const { paths, limits } = options;
  return [
    "run",
    "--detach",
    "--pull",
    "never",
    "--name",
    options.name,
    "--label",
    `${ROOT_LABEL}=${options.root}`,
    "--label",
    `${CONVERSATION_LABEL}=${options.conversation}`,
    "--init",
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,size=${limits.tmpfsSizeMib}m`,
    "--pids-limit",
    String(limits.pids),
    "--memory",
    `${limits.memoryMib}m`,
    "--memory-swap",
    `${limits.memoryMib}m`,
    "--cpus",
    String(limits.cpus),
    "--shm-size",
    "16m",
    "--log-driver",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    ...userOptions(options.runtime),
    "--env",
    `HOME=${paths.home}`,
    "--workdir",
    paths.workspace,
    "--mount",
    [
      "type=tmpfs",
      mountField("destination", paths.root),
      `tmpfs-size=${limits.conversationSizeMib * 1024 ** 2}`,
      "tmpfs-mode=1777",
    ].join(","),
    "--mount",
    bindMount(paths.workspace, paths.workspace, "readonly"),
    ...options.mounts.flatMap((mount) => ["--mount", mount]),
    "--entrypoint",
    "node",
    options.image,
    ...options.main,
  ];
};

/** Returns the failure of `action` as a reason that turns can't run. */
export const unavailableBecause = (action: string) => (error: { readonly message: string }) =>
  SupervisorUnavailable.make({ message: `Can't ${action}: ${error.message}` });

/**
 * The commands that start, check, and remove the supervisor containers of the sandbox root `root`
 * on `runtime`.
 */
export const sandboxCommands = Effect.fn("SupervisorSandbox.commands")(function* (
  root: string,
  limits: SupervisorLimits,
  runtime: SandboxRuntime,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runtimeCommand = (args: ReadonlyArray<string>) =>
    collectCommand(
      spawner,
      "prepare",
      runtime.runtime,
      args,
      { forceKillAfter: "2 seconds" },
      65536,
    ).pipe(Effect.timeout("30 seconds"));

  /** Connects the model relay of the running sandbox `container` for the scope. */
  const relay = (container: string, relayRoute: ModelRoute, model: ModelId) =>
    connectRelay({
      runtime: runtime.runtime,
      container,
      route: relayRoute,
      model,
      limits,
      run: runtimeCommand,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const startContainer = Effect.fn("SupervisorSandbox.startContainer")(function* (
    name: string,
    args: ReadonlyArray<string>,
  ) {
    yield* Effect.annotateCurrentSpan({ container: name, runtime: runtime.runtime });
    const started = yield* runtimeCommand(args).pipe(
      Effect.mapError(unavailableBecause("start the supervisor sandbox")),
    );
    if (started.exitCode !== 0)
      return yield* SupervisorUnavailable.make({
        message: `Can't start the supervisor sandbox: ${started.stderr.trim().split("\n")[0] || `exit code ${started.exitCode}`}`,
      });
    yield* Effect.logInfo("Started a supervisor sandbox", { container: name });
  });

  /** Removes the container `name`, and says whether the runtime removed it. */
  const removeContainer = (name: string): Effect.Effect<boolean> =>
    runtimeCommand(["rm", "--force", name]).pipe(
      Effect.flatMap(({ exitCode, stderr }) =>
        exitCode === 0
          ? Effect.logInfo("Removed a supervisor sandbox", { container: name }).pipe(
              Effect.as(true),
            )
          : Effect.logWarning("Could not remove a supervisor sandbox", {
              container: name,
              runtime: runtime.runtime,
              exitCode,
              stderr: stderr.trim().split("\n")[0],
            }).pipe(Effect.as(false)),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not remove a supervisor sandbox", {
          container: name,
          runtime: runtime.runtime,
          message: error.message,
        }).pipe(Effect.as(false)),
      ),
    );

  /** Fails unless the runtime applied the configured CPU, memory, swap and PID limits to `name`. */
  const verifyLimits = Effect.fn("SupervisorSandbox.verifyLimits")(function* (name: string) {
    yield* Effect.annotateCurrentSpan({ container: name, runtime: runtime.runtime });
    const enforced = yield* runtimeCommand([
      "exec",
      name,
      "sh",
      "-ec",
      CONTAINER_LIMITS_SCRIPT,
      "sh",
      String(limits.cpus),
      String(limits.memoryMib * 1024 ** 2),
      String(limits.pids),
    ]).pipe(Effect.mapError(unavailableBecause("verify supervisor resource limits")));
    if (enforced.exitCode === 0) return;
    yield* Effect.logWarning("The supervisor runtime did not enforce resource limits", {
      container: name,
      runtime: runtime.runtime,
    });
    return yield* SupervisorUnavailable.make({
      message:
        "The runtime did not enforce supervisor CPU, memory, zero-swap and PID limits; check cgroup v2 delegation",
    });
  });

  const listContainers = (conversation?: string) =>
    runtimeCommand([
      "ps",
      "--all",
      "--quiet",
      "--filter",
      `label=${ROOT_LABEL}=${root}`,
      ...(conversation === undefined
        ? []
        : ["--filter", `label=${CONVERSATION_LABEL}=${conversation}`]),
    ]).pipe(
      Effect.flatMap(({ exitCode, stdout }) =>
        exitCode === 0
          ? Effect.succeed(
              stdout
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
            )
          : Effect.fail(
              SupervisorUnavailable.make({ message: "Cannot list supervisor containers" }),
            ),
      ),
      Effect.mapError(unavailableBecause("list supervisor containers")),
    );
  const removeLabeled = Effect.fn("SupervisorSandbox.removeLabeled")(function* (
    conversation?: string,
  ) {
    yield* Effect.annotateCurrentSpan({ root, runtime: runtime.runtime });
    if (conversation !== undefined) yield* Effect.annotateCurrentSpan({ conversation });
    const containers = yield* listContainers(conversation);
    yield* Effect.forEach(containers, removeContainer, { discard: true });
    return (yield* listContainers(conversation)).length === 0;
  });
  /**
   * Removes the containers of `conversation`, or of every conversation, and says whether none
   * remains.
   */
  const cleanup = (conversation?: string) =>
    removeLabeled(conversation).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not remove labeled supervisor containers", {
          conversation,
          runtime: runtime.runtime,
          message: error.message,
        }).pipe(Effect.as(false)),
      ),
    );
  return { runtime, runtimeCommand, relay, startContainer, verifyLimits, listContainers, cleanup };
});

/** The commands of one container runtime for supervisor containers. */
export type SandboxCommands = Effect.Success<ReturnType<typeof sandboxCommands>>;
