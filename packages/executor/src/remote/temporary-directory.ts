import type { RemoteHost } from "@usine/agents/child-host";
import { AttemptId } from "@usine/core/attempt";
import type { InstanceId } from "@usine/core/instance";
import { safeSegment } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import { Effect, Option, Ref, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { bindMount, mountField } from "../bind-mount.ts";
import type { ExecutorOperation } from "../executor.ts";
import type { RemoteCommands } from "./commands.ts";
import type { ContainerRuntime } from "./runtime.ts";
import type { RuntimeStore } from "./store.ts";
import { directChildren } from "./sweep.ts";

/**
 * The directory in a Worker directory that holds the `/tmp` of each container. Its
 * children are named by instance ID, because instances that share a machine can share the Worker
 * directory too.
 */
export const TEMPORARY_DIRECTORIES = "container-tmp";

/**
 * The machine directory of a container's `/tmp`. The files are in its `files`; Docker's mount also
 * needs its `lower` and `work`, which stay empty.
 */
const TemporaryDirectory = Schema.String.pipe(Schema.brand("TemporaryDirectory"));
export type TemporaryDirectory = typeof TemporaryDirectory.Type;

/**
 * What a container belongs to. A listing of containers covers one scope, since a runtime lists only
 * the containers of its own store.
 */
export interface ContainerScope extends RuntimeStore {
  /** The value of the instance label, which the instances that share a GitHub App share too. */
  readonly instance: string;
  /** Tells apart the instances that share the App. */
  readonly instanceId: InstanceId;
}

const instanceDirectory = (workerDirectory: string, instanceId: InstanceId): string =>
  `${workerDirectory}/${TEMPORARY_DIRECTORIES}/${instanceId}`;

/** The hexadecimal digits of a store's digest in a directory's name. */
const STORE_DIGITS = 16;

/** Escapes the characters that separate the options and the layers of an overlay mount. */
const overlayPath = (path: string): string => path.replaceAll(/[\\,:]/gu, "\\$&");

/**
 * Returns the `--mount` value that puts `directory` at `/tmp` with `exec`, `nosuid`, and `nodev`.
 * Docker refuses these options on a bind mount, so there `/tmp` is an anonymous volume that mounts
 * `directory` as an overlay, which `rm --volumes` removes with the container.
 */
export const temporaryMount = (directory: TemporaryDirectory, runtime: ContainerRuntime): string =>
  runtime === "podman"
    ? [bindMount(`${directory}/files`, "/tmp", "writable"), "exec", "nosuid", "nodev"].join(",")
    : [
        "type=volume",
        mountField("destination", "/tmp"),
        "volume-driver=local",
        "volume-nocopy=true",
        "volume-opt=type=overlay",
        "volume-opt=device=overlay",
        mountField(
          "volume-opt",
          `o=${[
            `lowerdir=${overlayPath(`${directory}/lower`)}`,
            `upperdir=${overlayPath(`${directory}/files`)}`,
            `workdir=${overlayPath(`${directory}/work`)}`,
            "nosuid",
            "nodev",
          ].join(",")}`,
        ),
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
 * A script that creates the directory `$1` of a `/tmp` without files, in a parent that only the
 * SSH user can enter, also if the parent existed with another mode. Its `files` is writable for
 * every user, as `/tmp` is.
 */
const CREATE_SCRIPT = String.raw`
set -e
${REMOVE_TREE}
parent=$(dirname "$1")
(umask 077 && mkdir -p "$parent")
chmod 0700 "$parent"
remove_tree "$1"
(umask 077 && mkdir "$1" "$1/files" "$1/lower" "$1/work")
chmod 1777 "$1/files"
`.trim();

/** A script that prints each path directly under `$1`, NUL-terminated, or nothing if it's missing. */
const LIST_SCRIPT = '[ -d "$1" ] || exit 0; exec find "$1" -mindepth 1 -maxdepth 1 -print0';

/** What the labels of a container on the machine say about it. */
export interface LabeledContainer {
  readonly name: string;
  readonly worker: string;
  /** The Attempt it runs, or an empty string for a preflight's container. */
  readonly attemptId: string;
  /** Whether a preflight started it, so its directory is derived from its name. */
  readonly preflight: boolean;
  /** The recorded temporary directory, or an empty string if the container has none. */
  readonly directory: string;
}

const decodeWorker = Schema.decodeUnknownOption(WorkerName);
const decodeAttempt = Schema.decodeUnknownOption(AttemptId);

/**
 * A container and the directory that belongs to its worker and its Attempt or preflight, if its
 * labels are valid.
 */
interface DerivedContainer extends LabeledContainer {
  readonly derived: Option.Option<TemporaryDirectory>;
}

/**
 * Splits temporary directories into the ones a sweep removes and the ones in use. A label never
 * names a path to remove by itself: one that differs from its container's derived directory is in
 * `unverified`, and this sweep doesn't remove its path for another reason either.
 */
const planSweep = (options: {
  /** The directories of the scope on the machine under the Worker's directory. */
  readonly present: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<DerivedContainer>;
  readonly kept: ReadonlyArray<DerivedContainer>;
  readonly held: Iterable<string>;
}) => {
  const labeled = options.removed.filter(({ directory }) => directory !== "");
  const isVerified = ({ derived, directory }: DerivedContainer) =>
    Option.isSome(derived) && derived.value === directory;
  const verified = labeled.filter(isVerified);
  const unverified = labeled.filter((container) => !isVerified(container));
  const used = new Set<string>([
    ...options.held,
    ...options.kept.flatMap(({ directory, derived }) => [directory, ...Option.toArray(derived)]),
  ]);
  const spared = new Set([...used, ...unverified.map(({ directory }) => directory)]);
  const candidates = new Set([...verified.map(({ directory }) => directory), ...options.present]);
  return {
    unused: [...candidates].filter((path) => !spared.has(path)),
    kept: [...candidates].filter((path) => used.has(path)),
    unverified,
  };
};

/** Returns the operations on the temporary directories of containers. */
export const temporaryDirectoriesFor = Effect.fnUntraced(function* (commands: RemoteCommands) {
  const digests = yield* Digest.Digest;
  const digestOf = (text: string) =>
    digests.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));

  /** Returns the start of the path of each directory of `scope`, which a digest without a hyphen follows. */
  const scopePrefix = (workerDirectory: string, scope: ContainerScope) =>
    digestOf(scope.store).pipe(
      Effect.map(
        (store) =>
          `${instanceDirectory(workerDirectory, scope.instanceId)}/${scope.runtime}-${safeSegment(scope.instance)}-${store.slice(0, STORE_DIGITS)}-`,
      ),
    );

  /**
   * Returns the directory of the `/tmp` of `user`: an Attempt ID, or the name of a preflight's
   * container. The name has a digest, since an Attempt ID can exceed the length of a file name.
   */
  const directoryOf = Effect.fn("RemoteExecutor.temporaryDirectoryOf")(function* (
    workerDirectory: string,
    scope: ContainerScope,
    user: string,
  ) {
    const prefix = yield* scopePrefix(workerDirectory, scope);
    return TemporaryDirectory.make(`${prefix}${yield* digestOf(user)}`);
  });

  /** Derives the directory of `container` in `workers`, which holds each Worker's directory. */
  const derive = (workers: string, scope: ContainerScope) =>
    Effect.fnUntraced(function* (container: LabeledContainer) {
      const owner = Option.all([
        decodeWorker(container.worker),
        container.preflight ? Option.some(container.name) : decodeAttempt(container.attemptId),
      ]);
      if (Option.isNone(owner)) return { ...container, derived: Option.none() };
      const [worker, user] = owner.value;
      const directory = yield* directoryOf(`${workers}/${safeSegment(worker)}`, scope, user);
      return { ...container, derived: Option.some(directory) };
    });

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

  /**
   * Lists the directories of the instance ID of `scope` in `workerDirectory`. `unverifiable` has
   * the ones of another App, runtime, or store, whose containers a listing of `scope` doesn't show.
   */
  const list = Effect.fn("RemoteExecutor.listTemporaryDirectories")(function* (
    shell: RemoteHost,
    workerDirectory: string,
    scope: ContainerScope,
  ) {
    const root = instanceDirectory(workerDirectory, scope.instanceId);
    yield* Effect.annotateCurrentSpan({ host: shell.destination, root });
    const output = yield* commands.run("cleanup", shell, "sh", ["-c", LIST_SCRIPT, "sh", root]);
    const paths = yield* directChildren("cleanup", root, output);
    const prefix = yield* scopePrefix(workerDirectory, scope);
    const isOfScope = (path: string) => path.slice(0, path.lastIndexOf("-") + 1) === prefix;
    const unverifiable = paths.filter((path) => !isOfScope(path));
    if (unverifiable.length > 0)
      yield* Effect.logWarning(
        "Kept temporary directories of another container runtime, container store, or GitHub App, whose containers can still run",
        { host: shell.destination, ...scope, directories: unverifiable.join(",") },
      );
    return { present: paths.filter(isOfScope), unverifiable };
  });

  /**
   * Removes the directories of the `removed` containers, and the `present` ones that no container
   * uses. Keeps those of the `kept` containers and of the Attempts that hold one.
   */
  const sweep = Effect.fn("RemoteExecutor.sweepTemporaryDirectories")(function* (
    shell: RemoteHost,
    worker: WorkerName,
    options: {
      readonly workerDirectory: string;
      readonly scope: ContainerScope;
      readonly present: ReadonlyArray<string>;
      readonly removed: ReadonlyArray<LabeledContainer>;
      readonly kept: ReadonlyArray<LabeledContainer>;
    },
  ) {
    const fields = { worker, host: shell.destination, ...options.scope };
    yield* Effect.annotateCurrentSpan(fields);
    const workers = options.workerDirectory.slice(0, options.workerDirectory.lastIndexOf("/"));
    const derived = derive(workers, options.scope);
    const removed = yield* Effect.forEach(options.removed, derived);
    const kept = yield* Effect.forEach(options.kept, derived);
    // Read after the listing, so a directory created since then is held or not listed.
    const plan = planSweep({
      present: options.present,
      removed,
      kept,
      held: (yield* Ref.get(held)).keys(),
    });
    for (const { name, directory } of plan.unverified)
      yield* Effect.logWarning(
        "Kept the temporary directory that a removed container's label names, because it isn't the directory that belongs to the container",
        { ...fields, container: name, directory },
      );
    if (plan.kept.length > 0)
      yield* Effect.logInfo("Kept the temporary directories that containers use", {
        ...fields,
        kept: plan.kept.length,
      });
    else yield* Effect.logDebug("No container uses a temporary directory of the Worker", fields);
    yield* remove(shell, plan.unused);
  });

  return { directoryOf, hold, create, remove, list, sweep };
});
