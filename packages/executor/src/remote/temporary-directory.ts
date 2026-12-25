import type { RemoteHost } from "@usine/agents/child-host";
import { AttemptId } from "@usine/core/attempt";
import type { InstanceId } from "@usine/core/instance";
import { safeSegment } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import { Effect, Option, Ref, Schema } from "effect";
import { bindMount } from "../bind-mount.ts";
import type { ExecutorOperation } from "../executor.ts";
import type { RemoteCommands } from "./commands.ts";
import type { ContainerRuntime } from "./runtime.ts";
import { directChildren } from "./sweep.ts";

/**
 * The directory in a Worker directory that holds the `/tmp` of each Attempt container. Its
 * children are named by instance ID, because instances that share a machine can share the Worker
 * directory too.
 */
export const TEMPORARY_DIRECTORIES = "container-tmp";

/** The machine directory mounted at `/tmp` in an Attempt's container. */
const TemporaryDirectory = Schema.String.pipe(Schema.brand("TemporaryDirectory"));
export type TemporaryDirectory = typeof TemporaryDirectory.Type;

const instanceDirectory = (workerDirectory: string, instanceId: InstanceId): string =>
  `${workerDirectory}/${TEMPORARY_DIRECTORIES}/${instanceId}`;

/**
 * Returns the machine directory of `attemptId`'s `/tmp`. Unlike `safeSegment`, the name differs
 * for each ID: it has the code point of each escaped character.
 */
export const temporaryDirectoryOf = (
  workerDirectory: string,
  instanceId: InstanceId,
  attemptId: AttemptId,
): TemporaryDirectory => {
  const name = attemptId.replaceAll(
    /[^A-Za-z0-9-]/gu,
    (character) => `_${(character.codePointAt(0) ?? 0).toString(16)}_`,
  );
  return TemporaryDirectory.make(`${instanceDirectory(workerDirectory, instanceId)}/${name}`);
};

/**
 * Returns the mount of `source` at `/tmp`. Docker has no `exec`, `nosuid`, or `nodev` option for a
 * bind mount and refuses them, so there the mount has the options of the filesystem of `source`.
 */
export const temporaryMount = (source: TemporaryDirectory, runtime: ContainerRuntime): string =>
  [
    bindMount(source, "/tmp", "writable"),
    ...(runtime === "podman" ? ["exec", "nosuid", "nodev"] : []),
  ].join(",");

/**
 * A shell function that removes a directory. An Attempt can leave directories without write
 * permission, such as a Go module cache, which `rm` can't empty until they have it.
 */
const REMOVE_TREE = String.raw`
remove_tree() {
  rm -rf "$1" 2>/dev/null && return
  chmod -R u+rwX "$1" || true
  rm -rf "$1"
}
`.trim();

/** A script that removes each directory in `$@`. Fails if one remains. */
const REMOVE_SCRIPT = String.raw`
${REMOVE_TREE}
status=0
for directory in "$@"; do remove_tree "$directory" || status=1; done
exit "$status"
`.trim();

/**
 * A script that creates the empty directory `$1`, writable for every user as `/tmp` is, in a
 * parent that only the SSH user can enter, also if the parent existed with another mode.
 */
const CREATE_SCRIPT = String.raw`
set -e
${REMOVE_TREE}
parent=$(dirname "$1")
(umask 077 && mkdir -p "$parent")
chmod 0700 "$parent"
remove_tree "$1"
mkdir "$1"
chmod 1777 "$1"
`.trim();

/** A script that prints each path directly under `$1`, NUL-terminated, or nothing if it's missing. */
const LIST_SCRIPT = '[ -d "$1" ] || exit 0; exec find "$1" -mindepth 1 -maxdepth 1 -print0';

/** What the labels of a container on the machine say about it. */
export interface LabeledContainer {
  readonly name: string;
  readonly worker: string;
  readonly attemptId: string;
  /** The recorded temporary directory, or an empty string if the container has none. */
  readonly directory: string;
}

const decodeWorker = Schema.decodeUnknownOption(WorkerName);
const decodeAttempt = Schema.decodeUnknownOption(AttemptId);

/**
 * Splits temporary directories into the ones a sweep removes and the ones in use. A label never
 * names a path to remove by itself: a container's directory is derived from its worker and Attempt
 * under the machine's `workers` directory, and a label with another path is in `unverified`.
 */
const planSweep = (options: {
  readonly workerDirectory: string;
  readonly instanceId: InstanceId;
  /** The directories on the machine under the Worker's directory of the instance. */
  readonly present: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<LabeledContainer>;
  readonly kept: ReadonlyArray<LabeledContainer>;
  readonly held: Iterable<string>;
}) => {
  const workers = options.workerDirectory.slice(0, options.workerDirectory.lastIndexOf("/"));
  const derived = ({ worker, attemptId }: LabeledContainer): ReadonlyArray<string> =>
    Option.toArray(
      Option.map(
        Option.all([decodeWorker(worker), decodeAttempt(attemptId)]),
        ([workerName, attempt]) =>
          temporaryDirectoryOf(
            `${workers}/${safeSegment(workerName)}`,
            options.instanceId,
            attempt,
          ),
      ),
    );
  const labeled = options.removed.filter(({ directory }) => directory !== "");
  const verified = labeled.filter((container) => derived(container).includes(container.directory));
  const used = new Set([
    ...options.held,
    ...options.kept.flatMap((container) => [container.directory, ...derived(container)]),
  ]);
  const candidates = new Set([...verified.map(({ directory }) => directory), ...options.present]);
  return {
    unused: [...candidates].filter((path) => !used.has(path)),
    kept: [...candidates].filter((path) => used.has(path)),
    unverified: labeled.filter((container) => !verified.includes(container)),
  };
};

/** Returns the operations on the temporary directories of Attempt containers. */
export const temporaryDirectoriesFor = Effect.fnUntraced(function* (commands: RemoteCommands) {
  // The number of holds on each directory, by path. A connection change reaches the same machine
  // through another destination, so the machine isn't part of the key.
  const held = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const count = (directory: TemporaryDirectory, change: 1 | -1) =>
    Ref.update(held, (current) => {
      const next = new Map(current);
      const holds = (current.get(directory) ?? 0) + change;
      if (holds > 0) next.set(directory, holds);
      else next.delete(directory);
      return next;
    });

  /**
   * Keeps `directory` from every sweep of this process until the caller's scope closes. Its
   * container isn't on the machine yet while it starts, so only the hold shows that it's in use.
   */
  const hold = (directory: TemporaryDirectory) =>
    Effect.acquireRelease(count(directory, 1), () => count(directory, -1));

  /** Creates `directory` empty, after its earlier container is confirmed gone. */
  const create = Effect.fn("RemoteExecutor.createTemporaryDirectory")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    directory: TemporaryDirectory,
  ) {
    yield* Effect.annotateCurrentSpan({ host: shell.destination, directory });
    yield* commands.run(operation, shell, "sh", ["-c", CREATE_SCRIPT, "sh", directory]);
  });

  /** Removes the directories of removed containers. Logs a failure, since the next sweep tries again. */
  const remove = Effect.fn("RemoteExecutor.removeTemporaryDirectories")(function* (
    shell: RemoteHost,
    directories: ReadonlyArray<string>,
  ) {
    const fields = { host: shell.destination, directories: directories.join(",") };
    yield* Effect.annotateCurrentSpan(fields);
    if (directories.length === 0) return;
    yield* commands.run("cleanup", shell, "sh", ["-c", REMOVE_SCRIPT, "sh", ...directories]).pipe(
      Effect.tap(() =>
        Effect.logInfo("Removed the temporary directories of removed containers", fields),
      ),
      Effect.tapError((error) =>
        Effect.logWarning(
          "Could not remove the temporary directories of removed containers; the next process that uses the Worker removes them",
          { ...fields, message: error.message },
        ),
      ),
      Effect.ignore,
    );
  });

  /** Lists the directories of `instanceId` in `workerDirectory`. */
  const list = Effect.fn("RemoteExecutor.listTemporaryDirectories")(function* (
    shell: RemoteHost,
    workerDirectory: string,
    instanceId: InstanceId,
  ) {
    const root = instanceDirectory(workerDirectory, instanceId);
    yield* Effect.annotateCurrentSpan({ host: shell.destination, root });
    const output = yield* commands.run("cleanup", shell, "sh", ["-c", LIST_SCRIPT, "sh", root]);
    return yield* directChildren("cleanup", root, output);
  });

  /**
   * Removes the directories of the `removed` containers, and the `present` ones that no container
   * uses. Keeps those of the `kept` containers and of the Attempts that hold one.
   */
  const sweep = Effect.fn("RemoteExecutor.sweepTemporaryDirectories")(function* (
    shell: RemoteHost,
    worker: WorkerName,
    options: Omit<Parameters<typeof planSweep>[0], "held">,
  ) {
    const fields = { worker, host: shell.destination, instanceId: options.instanceId };
    yield* Effect.annotateCurrentSpan(fields);
    // Read after the listing, so a directory created since then is held or not listed.
    const plan = planSweep({ ...options, held: (yield* Ref.get(held)).keys() });
    for (const { name, directory } of plan.unverified)
      yield* Effect.logWarning(
        "Kept the temporary directory that a removed container's label names, because it isn't the directory of the container's worker and attempt",
        { ...fields, container: name, directory },
      );
    if (plan.kept.length > 0)
      yield* Effect.logInfo("Kept the temporary directories that attempts use", {
        ...fields,
        kept: plan.kept.length,
      });
    else yield* Effect.logDebug("No attempt uses a temporary directory of the Worker", fields);
    yield* remove(shell, plan.unused);
  });

  return { hold, create, remove, list, sweep };
});
