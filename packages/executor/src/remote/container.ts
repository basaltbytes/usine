import { bindMount, mountField } from "../bind-mount.ts";
import { catalog } from "@usine/agents/harness";
import {
  CHILD_KILL_SCRIPT,
  ExecShell,
  type RemoteHost,
  RemoteShell,
  type ShellContainer,
} from "@usine/agents/child-host";
import type { Harness } from "@usine/core/agent/brain";
import {
  type AttemptId,
  ContainerOutOfMemoryKills,
  MAX_KILLED_PROCESSES,
} from "@usine/core/attempt";
import type { Sink } from "@usine/core/attempt/channel";
import { safeSegment } from "@usine/core/repository";
import {
  ContainerId,
  type ContainerImage,
  type ContainerLimits,
  type ContainerScratchMib,
  type WorkerName,
} from "@usine/core/worker";
import { Duration, Effect, Option, Redacted, Ref, Schema } from "effect";
import { type ExecutorOperation, ExecutorOperationError } from "../executor.ts";
import type { RemoteCommands } from "./commands.ts";
import { type ContainerRuntime, runtimeOptions } from "./runtime.ts";
import { readKilledProcesses } from "./memory.ts";
import { confirmStore } from "./store.ts";
import {
  type ContainerScope,
  type TemporaryDirectory,
  temporaryDirectoriesFor,
  temporaryMount,
} from "./temporary-directory.ts";

export const PNPM_STORE_VOLUME = "usine-pnpm-store";
export const PNPM_STORE_PATH = "/home/usine/.local/share/pnpm/store";
export const PNPM_STORE_MOUNT = `${PNPM_STORE_VOLUME}:${PNPM_STORE_PATH}:nocopy`;

const decodeRunDuration = Schema.decodeUnknownEffect(
  Schema.NonEmptyString.pipe(
    Schema.decodeTo(
      Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    ),
  ),
);

/** The volumes that every container of a machine shares, and where each container mounts them. */
export const SHARED_CACHES = [
  { volume: PNPM_STORE_VOLUME, path: PNPM_STORE_PATH },
  {
    volume: "usine-turbo-cache",
    path: "/home/usine/.cache/turbo",
  },
].map(({ volume, path }) => ({
  volume,
  path,
  mount: `${volume}:${path}:nocopy`,
}));

/** Initializes volume `$3` using runtime `$1`, image `$2`, mount `$4`, and path `$5`. */
export const PREPARE_CACHE_SCRIPT = String.raw`
set -eu
"$1" volume create "$3" >/dev/null
runtime=$1 image=$2 volume=$3 mount=$4 path=$5
shift 5
if [ "$runtime" = podman ]; then set -- --userns=keep-id --cgroupns=private --http-proxy=false; fi
started=$(date +%s%3N) || started=
status=0
"$runtime" run --rm --network none "$@" --user 0 --volume "$mount" --entrypoint sh "$image" -ec '
  owner=$(id -u usine)
  current=$(stat -c %u "$1")
  if [ "$current" = "$owner" ]; then exit 0; fi
  if [ "$current" != 0 ] || [ -n "$(find "$1" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
    echo "Cache volume $2 belongs to UID $current, but the image usine user has UID $owner. Remove containers that reference it, then run: $3 volume rm $2" >&2
    exit 1
  fi
  chmod 0755 "$1"
  chown -h "$owner" "$1"
' sh "$path" "$volume" "$runtime" || status=$?
finished=$(date +%s%3N) || finished=
case "$started:$finished" in
  *[!0-9:]*|:*|*:) printf '%s\n' "$started:$finished" ;;
  *) printf '%s\n' "$((finished - started))" ;;
esac
exit "$status"
`.trim();

/** The labels on each container, so a later process finds the ones it left. */
const INSTANCE_LABEL = "dev.usine.instance";
const INSTANCE_ID_LABEL = "dev.usine.instance-id";
const PROCESS_LABEL = "dev.usine.process";
const WORKER_LABEL = "dev.usine.worker";
const ATTEMPT_LABEL = "dev.usine.attempt";
/** The machine directory mounted at the container's `/tmp`, which is removed with the container. */
const TEMPORARY_LABEL = "dev.usine.temporary-directory";
/** The label that tells a preflight's container from an Attempt's. Its value is the Worker. */
const PREFLIGHT_LABEL = "dev.usine.preflight";
/** The lifetime of a preflight's container if no process removes it, in seconds. */
const PREFLIGHT_CONTAINER_SECONDS = 900;

/** The home directory of the image's `usine` user (`infra/worker-image/Dockerfile`). */
const CONTAINER_HOME = "/home/usine";
/** The image's entrypoint copies the files under this directory into `CONTAINER_HOME`. */
const SEED_DIRECTORY = "/usr/local/share/usine/seed";

/** The image and limits of each Attempt container on a Worker. */
export interface ContainerSettings extends ContainerScope {
  /** Identifies the executor that started the container across connection aliases. */
  readonly process: string;
  readonly hosts: Readonly<Record<string, string>>;
  readonly image: ContainerImage;
  readonly limits: ContainerLimits;
  readonly shmSizeMib: ContainerScratchMib;
}

/** How a Worker runs an Attempt's commands on its machine. */
export type AttemptIsolation =
  /** The SSH user's shell runs every command, so concurrent Attempts can read each other's files and processes. */
  | { readonly _tag: "SharedUser" }
  /** Each Attempt's commands run in its own container; the SSH user's shell runs only the container's lifecycle and the cached clone's fetch. */
  | { readonly _tag: "Container"; readonly settings: ContainerSettings };

export const sharedUser: AttemptIsolation = { _tag: "SharedUser" };

/** Returns the name of `attemptId`'s container. */
export const attemptContainerName = (attemptId: AttemptId): string =>
  `usine-${safeSegment(attemptId)}`;

/**
 * Returns the file whose presence records that `attemptId`'s checkout was mounted in a
 * container. It's outside every container's mounts, so no Attempt can create or remove it.
 */
export const containerCheckoutMarker = (workerDirectory: string, attemptId: AttemptId): string =>
  `${workerDirectory}/container-checkouts/${safeSegment(attemptId)}`;

/** A script that creates the empty file `$1` and its directory. */
const MARK_SCRIPT = 'mkdir -p "$(dirname "$1")" && : > "$1"';

/** A machine directory mounted writable at a container path. */
export interface WritableMount {
  readonly source: string;
  readonly destination: string;
}

interface ContainerBase {
  readonly name: string;
  readonly settings: ContainerSettings;
  readonly worker: WorkerName;
  /** Holds the machine directory of the container's `/tmp`, which is removed with the container. */
  readonly workerDirectory: string;
  /**
   * The harnesses that authenticate with the SSH user's login, whose login files the container
   * gets. A harness whose credential comes from the Gateway or an API key isn't one of them.
   */
  readonly logins: ReadonlyArray<Harness>;
  /** Variables set in the container without secrets. */
  readonly environment: Readonly<Record<string, string>>;
}

/** The container that a preflight probes harnesses in. */
interface PreflightContainer extends ContainerBase {
  readonly _tag: "Preflight";
}

/** The container that runs an Attempt's commands. */
export interface AttemptContainer extends ContainerBase {
  readonly _tag: "Attempt";
  readonly attemptId: AttemptId;
  /**
   * The Attempt's checkout, mounted read-write at its own path in the Worker's `attempts`, which
   * is otherwise an empty directory in the container for the children's PID files.
   */
  readonly worktree: string;
  /** Machine directories mounted read-only at their own paths. */
  readonly readOnly: ReadonlyArray<string>;
  /** Machine directories of the Attempt mounted read-write, each of which must exist. */
  readonly writable: ReadonlyArray<WritableMount>;
  /** Variables set in the container through the container CLI's standard input, never a command line. */
  readonly secrets: Readonly<Record<string, Redacted.Redacted<string>>>;
}

/** One container to start on a machine. */
export type ContainerSpec = PreflightContainer | AttemptContainer;

/**
 * A script that removes a container named `$2` left from an earlier start, then prints `replaced`
 * if there was one or else `new`, the SSH user's home, and each of the following arguments that
 * exists: the first `$3` are absolute paths, and the rest are paths under the home. Fails if the
 * container exists and can't be removed, since its processes can still use its files.
 */
const PREPARE_SCRIPT = String.raw`
if "$1" container inspect "$2" >/dev/null 2>&1; then earlier=replaced; else earlier=new; fi
if ! failure=$("$1" rm --force --volumes "$2" 2>&1); then
  case "$failure" in
    *"No such container"*|*"no such container"*) ;;
    *) printf "Can't remove the earlier container %s: %s\n" "$2" "$failure" >&2; exit 1 ;;
  esac
fi
printf '%s\n' "$earlier" "$HOME"
absolute=$3
shift 3
while [ "$#" -gt 0 ]; do
  if [ "$absolute" -gt 0 ]; then path=$1; absolute=$((absolute - 1)); else path=$HOME/$1; fi
  if test -e "$path"; then printf '%s\n' "$1"; fi
  shift
done
`.trim();

/**
 * A script that stops the children recorded in container `$2` for the checkout `$4` with the
 * kill script `$3`. Prints `no-container` if the container doesn't exist and
 * `container-stopped` if it doesn't run, since then no child can run in it.
 */
export const STOP_CHILDREN_SCRIPT = String.raw`
if ! state=$("$1" container inspect --format '{{.State.Running}}' "$2" 2>&1); then
  case "$state" in
    *"No such"*|*"no such container"*) echo no-container; exit 0 ;;
  esac
  printf '%s\n' "$state" >&2
  exit 1
fi
if [ "$state" != true ]; then echo container-stopped; exit 0; fi
exec "$1" exec "$2" sh -c "$3" sh "$4"
`.trim();

/** The `container inspect` format of a container's status, exit code, and out-of-memory kill. */
const STATE_FORMAT = "{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}";

/**
 * A script that prints `container <ID>` for container `$2`, then the `memory.events` of its
 * cgroup if it runs, or `oom_kill 1` if it stopped because the kernel killed its init for memory.
 */
const MEMORY_EVENTS_SCRIPT = String.raw`
state=$("$1" container inspect --format '{{.Id}} {{.State.Running}} {{.State.OOMKilled}}' "$2") || exit 1
set -- "$1" "$2" $state
echo "container $3"
case "$4 $5" in
  "true "*) exec "$1" exec "$2" cat /sys/fs/cgroup/memory.events ;;
  *" true") echo "oom_kill 1" ;;
  *) echo "oom_kill 0" ;;
esac
`.trim();

/** The container's ID in the output of `MEMORY_EVENTS_SCRIPT`. */
const CONTAINER_LINE = /^container (\S*)$/mu;

/** The count of processes that the kernel killed for memory in a cgroup's `memory.events`. */
const OOM_KILL_LINE = /^oom_kill (\d+)$/mu;

const decodeContainerId = Schema.decodeUnknownEffect(ContainerId);

/** Separates the fields of `LIST_FORMAT`; no name or label that usine writes has it. */
const FIELD_SEPARATOR = "\u001F";

/** The `ps` format of `parseListing`. */
const LIST_FORMAT = [
  "{{.Names}}",
  ...[PROCESS_LABEL, WORKER_LABEL, ATTEMPT_LABEL, PREFLIGHT_LABEL, TEMPORARY_LABEL].map(
    (label) => `{{.Label "${label}"}}`,
  ),
].join(FIELD_SEPARATOR);

const decodeListing = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Tuple([
      Schema.NonEmptyString,
      Schema.String,
      Schema.String,
      Schema.String,
      Schema.String,
      Schema.String,
    ]),
  ),
);

/**
 * Parses a list of containers in `LIST_FORMAT`. Fails on another shape, which could hide a
 * container in use.
 */
const parseListing = (output: string) =>
  decodeListing(
    output
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.split(FIELD_SEPARATOR)),
  ).pipe(
    Effect.mapBoth({
      onSuccess: (rows) =>
        rows.map(([name, owner, worker, attemptId, preflight, directory]) => ({
          name,
          owner,
          worker,
          attemptId,
          preflight: preflight !== "",
          directory,
        })),
      onFailure: (cause) =>
        ExecutorOperationError.make({
          operation: "cleanup",
          message: "The container runtime returned an invalid list of containers",
          cause,
        }),
    }),
  );

/**
 * A script that runs `$@` with this script's standard input through a pipe. `docker run
 * --env-file /dev/stdin` can't open a socket, which sshd and some process spawners give as
 * standard input.
 */
const PIPED_STDIN_SCRIPT = 'cat | "$@"';

/**
 * Returns the login files of `harness` under the SSH user's home. The container mounts each
 * `mounted` file read-write, so the harness can refresh its token, and copies each other file
 * when it starts.
 */
export const loginFiles = (
  harness: Harness,
): ReadonlyArray<{ readonly file: string; readonly mounted: boolean }> =>
  Option.toArray(catalog.get(harness)).flatMap(({ worker }) => [
    ...worker.login.mounted.map((file) => ({ file, mounted: true })),
    ...worker.login.seeded.map((file) => ({ file, mounted: false })),
  ]);

/** Returns the `--env-file` content for `variables`. Fails on a value the file format can't hold. */
const environmentFile = (
  operation: ExecutorOperation,
  variables: Readonly<Record<string, string>>,
): Effect.Effect<Redacted.Redacted<string>, ExecutorOperationError> => {
  const entries = Object.entries(variables);
  const multiline = entries.find(([, value]) => value.includes("\n"));
  if (multiline !== undefined)
    return Effect.fail(
      ExecutorOperationError.make({
        operation,
        message: `Can't set ${multiline[0]} in a container: its value has a line break`,
        cause: new Error(`${multiline[0]} has a line break`),
      }),
    );
  return Effect.succeed(
    Redacted.make(entries.map(([name, value]) => `${name}=${value}\n`).join("")),
  );
};

/** Returns the log fields of the container of `spec` on the machine of `shell`. */
const containerFields = (shell: RemoteHost, spec: ContainerSpec) => ({
  worker: spec.worker,
  host: shell.destination,
  container: spec.name,
  image: spec.settings.image,
  runtime: spec.settings.runtime,
  ...(spec._tag === "Attempt" && { attemptId: spec.attemptId }),
});

/** Returns the shell that runs commands in the container `name` on the machine of `shell`. */
const containerShell = (shell: RemoteHost, name: string, runtime: ContainerRuntime): RemoteHost => {
  const container: ShellContainer = { runtime, name };
  return shell._tag === "RemoteShell"
    ? RemoteShell.make({
        ssh: shell.ssh,
        sshEnvironment: shell.sshEnvironment,
        destination: shell.destination,
        container,
      })
    : ExecShell.make({ transport: shell.transport, destination: shell.destination, container });
};

/**
 * Returns the operations on the containers of a machine: start one for an Attempt or a
 * preflight, stop an Attempt's children in it, and remove the containers that an earlier
 * process left.
 */
export const containersFor = Effect.fnUntraced(function* (commands: RemoteCommands) {
  const temporaryDirectories = yield* temporaryDirectoriesFor(commands);

  const prepareCaches = Effect.fn("RemoteExecutor.prepareSharedCaches")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    image: ContainerImage,
    worker: WorkerName,
    runtime: ContainerRuntime,
  ) {
    const fields = { worker, host: shell.destination, image, runtime };
    yield* Effect.annotateCurrentSpan(fields);
    for (const { volume, mount, path } of SHARED_CACHES) {
      const [duration, prepared] = yield* commands
        .inspect(operation, shell, "sh", [
          "-c",
          PREPARE_CACHE_SCRIPT,
          "sh",
          runtime,
          image,
          volume,
          mount,
          path,
        ])
        .pipe(Effect.timed);
      if (prepared.exitCode !== 0) {
        const message = `Can't prepare shared cache volume ${volume}: ${prepared.stderr.trim() || `exit code ${prepared.exitCode}`}`;
        yield* Effect.logWarning(message, {
          ...fields,
          volume,
          durationMillis: Duration.toMillis(duration),
          exitCode: prepared.exitCode,
        });
        return yield* ExecutorOperationError.make({
          operation,
          message,
          cause: new Error(prepared.stderr),
        });
      }
      const runTiming = yield* decodeRunDuration(prepared.stdout.trim()).pipe(
        Effect.map((runDurationMillis) => ({ runDurationMillis })),
        Effect.catchTag("SchemaError", () =>
          Effect.logDebug("Could not read the shared cache container run duration", {
            ...fields,
            volume,
            stdout: prepared.stdout,
          }).pipe(Effect.as({})),
        ),
      );
      yield* Effect.logInfo("Prepared shared cache volume", {
        ...fields,
        volume,
        path,
        ...runTiming,
        durationMillis: Duration.toMillis(duration),
      });
    }
  });

  /**
   * Removes the container `name` of `scope`, then the directory mounted at its `/tmp`. Keeps the
   * directory if the container can't be removed, or if the runtime now reaches another store, since
   * the container's processes can still use it.
   */
  const remove = Effect.fn("RemoteExecutor.removeContainer")(function* (
    shell: RemoteHost,
    name: string,
    scope: ContainerScope,
    temporaryDirectory: TemporaryDirectory,
  ) {
    yield* Effect.annotateCurrentSpan({ host: shell.destination, container: name });
    yield* commands.run("cleanup", shell, scope.runtime, ["rm", "--force", "--volumes", name]).pipe(
      // Docker also succeeds for a container that its daemon doesn't have.
      Effect.andThen(confirmStore(commands, "cleanup", shell, scope)),
      Effect.tap(() =>
        Effect.logInfo("Removed the container", { host: shell.destination, container: name }),
      ),
      Effect.andThen(temporaryDirectories.remove(shell, [temporaryDirectory])),
      Effect.tapError((error) =>
        Effect.logWarning(
          "Could not remove the container; the next process that uses the Worker removes it",
          { host: shell.destination, container: name, message: error.message },
        ),
      ),
      Effect.ignore,
    );
  });

  /**
   * Starts the container of `spec` on the machine of `shell`, replacing one with the same name,
   * with an empty `/tmp`, and removes it when the caller's scope closes. Returns the shell that
   * runs commands in it. Fails if the replaced container can't be removed, if the runtime
   * reaches another store than the one in `spec`, or if a writable directory of `spec` is missing on
   * the machine; skips a missing read-only path or login file.
   */
  const start = Effect.fn("RemoteExecutor.startContainer")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    spec: ContainerSpec,
  ) {
    const fields = containerFields(shell, spec);
    yield* Effect.annotateCurrentSpan(fields);
    const logins = spec.logins.flatMap(loginFiles);
    const attempt = spec._tag === "Attempt" ? Option.some(spec) : Option.none();
    const { readOnly: wantedReadOnly, writable } = Option.getOrElse(attempt, () => ({
      readOnly: [],
      writable: [],
    }));
    const temporaryDirectory = yield* temporaryDirectories.directoryOf(
      spec.workerDirectory,
      spec.settings,
      spec._tag === "Attempt" ? spec.attemptId : spec.name,
    );
    const [earlier, home = "", ...present] = (yield* commands.run(operation, shell, "sh", [
      "-c",
      PREPARE_SCRIPT,
      "sh",
      spec.settings.runtime,
      spec.name,
      String(wantedReadOnly.length + writable.length),
      ...wantedReadOnly,
      ...writable.map(({ source }) => source),
      ...logins.map(({ file }) => file),
    ])).split("\n");
    if (earlier === "replaced")
      yield* Effect.logInfo("Removed the earlier container of the same name to replace it", fields);
    if (!home.startsWith("/"))
      return yield* ExecutorOperationError.make({
        operation,
        message: "The SSH user's home on the machine isn't an absolute path",
        cause: new Error(home),
      });
    const found = logins.filter(({ file }) => present.includes(file));
    const readOnly = wantedReadOnly.filter((path) => present.includes(path));
    const missingWritable = writable
      .map(({ source }) => source)
      .filter((path) => !present.includes(path));
    if (missingWritable.length > 0) {
      const message = `The container can't start without these directories that the Attempt writes, which are missing on the machine: ${missingWritable.join(", ")}`;
      yield* Effect.logWarning(message, { ...fields, missing: missingWritable.join(",") });
      return yield* ExecutorOperationError.make({
        operation,
        message,
        cause: new Error(missingWritable.join("\n")),
      });
    }
    const missing = [
      ...wantedReadOnly.filter((path) => !present.includes(path)),
      ...logins.filter(({ file }) => !present.includes(file)).map(({ file }) => `${home}/${file}`),
    ];
    if (missing.length > 0)
      yield* Effect.logWarning("The container doesn't mount these missing machine paths", {
        ...fields,
        missing: missing.join(","),
      });
    const envFile = yield* environmentFile(operation, {
      ...spec.environment,
      TMPDIR: "/tmp",
      ...Object.fromEntries(
        Object.entries(Option.isSome(attempt) ? attempt.value.secrets : {}).map(([name, value]) => [
          name,
          Redacted.value(value),
        ]),
      ),
    });
    const labels = [
      `${INSTANCE_LABEL}=${spec.settings.instance}`,
      `${INSTANCE_ID_LABEL}=${spec.settings.instanceId}`,
      `${WORKER_LABEL}=${spec.worker}`,
      `${PROCESS_LABEL}=${spec.settings.process}`,
      `${TEMPORARY_LABEL}=${temporaryDirectory}`,
    ];
    const lifetime = Option.match(attempt, {
      onNone: () => ({
        labels: [...labels, `${PREFLIGHT_LABEL}=${spec.worker}`],
        options: ["--rm"],
        command: ["sleep", String(PREFLIGHT_CONTAINER_SECONDS)],
      }),
      onSome: ({ attemptId }) => ({
        labels: [...labels, `${ATTEMPT_LABEL}=${attemptId}`],
        options: [],
        command: [],
      }),
    });
    const mounts = [
      temporaryMount(temporaryDirectory, spec.settings.runtime),
      ...Option.toArray(attempt).flatMap(({ workerDirectory, worktree }) => [
        [
          "type=tmpfs",
          mountField("destination", `${workerDirectory}/attempts`),
          "tmpfs-mode=1777",
        ].join(","),
        bindMount(worktree, worktree, "writable"),
      ]),
      ...readOnly.map((path) => bindMount(path, path, "readonly")),
      ...writable.map(({ source, destination }) => bindMount(source, destination, "writable")),
      ...found.map(({ file, mounted }) =>
        mounted
          ? bindMount(`${home}/${file}`, `${CONTAINER_HOME}/${file}`, "writable")
          : bindMount(`${home}/${file}`, `${SEED_DIRECTORY}/${file}`, "readonly"),
      ),
    ];
    // Host networking keeps the machine's nftables rules, which admit only the Gateway, in front
    // of the container.
    const args = [
      "run",
      ...runtimeOptions(spec.settings.runtime),
      "--detach",
      "--name",
      spec.name,
      ...lifetime.options,
      ...lifetime.labels.flatMap((label) => ["--label", label]),
      "--network",
      "host",
      ...Object.entries(spec.settings.hosts).flatMap(([host, address]) => [
        "--add-host",
        `${host}:${address}`,
      ]),
      "--cpus",
      String(spec.settings.limits.cpus),
      "--memory",
      `${spec.settings.limits.memoryMib}m`,
      "--memory-swap",
      `${spec.settings.limits.memoryMib}m`,
      "--pids-limit",
      String(spec.settings.limits.pids),
      "--shm-size",
      `${spec.settings.shmSizeMib}m`,
      "--env-file",
      "/dev/stdin",
      ...SHARED_CACHES.flatMap(({ mount }) => ["--volume", mount]),
      ...mounts.flatMap((mount) => ["--mount", mount]),
      spec.settings.image,
      ...lifetime.command,
    ];
    // Held before the directory exists and until it's removed, so no sweep takes it for a leftover.
    yield* temporaryDirectories.hold(temporaryDirectory);
    yield* Effect.addFinalizer(() =>
      remove(shell, spec.name, spec.settings, temporaryDirectory).pipe(Effect.orDie),
    );
    // The earlier container is gone only if it was looked for in the store of this directory.
    yield* confirmStore(commands, operation, shell, spec.settings);
    yield* temporaryDirectories.create(operation, shell, temporaryDirectory);
    yield* commands
      .runWithInput(
        operation,
        shell,
        "sh",
        ["-c", PIPED_STDIN_SCRIPT, "sh", spec.settings.runtime, ...args],
        envFile,
      )
      .pipe(Effect.ensuring(Effect.sync(() => Redacted.wipeUnsafe(envFile))));
    // A container in another store would use a directory that a sweep of this store removes.
    yield* confirmStore(commands, operation, shell, spec.settings);
    yield* Effect.logInfo("Started the container", {
      ...fields,
      shmSizeMib: spec.settings.shmSizeMib,
      temporaryDirectory,
      logins: found.map(({ file }) => file).join(","),
      readOnly: readOnly.join(","),
    });
    return containerShell(shell, spec.name, spec.settings.runtime);
  });

  /**
   * Stops the children recorded in the container `name` for the checkout `worktree`. Succeeds
   * without stopping anything if the container doesn't exist or doesn't run.
   */
  const stopChildren = Effect.fn("RemoteExecutor.stopContainerChildren")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    name: string,
    worktree: string,
    runtime: ContainerRuntime,
  ) {
    yield* Effect.annotateCurrentSpan({ host: shell.destination, container: name, worktree });
    const outcome = yield* commands.run(operation, shell, "sh", [
      "-c",
      STOP_CHILDREN_SCRIPT,
      "sh",
      runtime,
      name,
      CHILD_KILL_SCRIPT,
      worktree,
    ]);
    yield* Effect.logInfo("Confirmed no child of the Attempt runs in its container", {
      host: shell.destination,
      container: name,
      worktree,
      children: outcome.trim().split("\n"),
    });
  });

  /**
   * Starts the container of `spec` again if it stopped, such as after an out-of-memory kill or a
   * signal to its init. Returns `running` if it still ran, else `started`, or `startedAfterOomKill`
   * if the kernel killed its init for memory. The scope that started it still removes it. Fails if
   * it doesn't exist.
   */
  const ensureRunning = Effect.fn("RemoteExecutor.ensureContainerRunning")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    spec: ContainerSpec,
  ) {
    const fields = containerFields(shell, spec);
    yield* Effect.annotateCurrentSpan(fields);
    const [status = "", exitCode = "", oomKilled = ""] = (yield* commands.run(
      operation,
      shell,
      spec.settings.runtime,
      ["container", "inspect", "--format", STATE_FORMAT, spec.name],
    ))
      .trim()
      .split(" ");
    if (status === "running") {
      yield* Effect.logDebug("The container still runs", fields);
      return "running" as const;
    }
    yield* Effect.logWarning("The container stopped; starting it again", {
      ...fields,
      status,
      exitCode,
      oomKilled,
    });
    yield* commands.run(operation, shell, spec.settings.runtime, ["start", spec.name]);
    return oomKilled === "true" ? ("startedAfterOomKill" as const) : ("started" as const);
  });

  /**
   * Returns the ID of the container of `spec` and the number of processes that the kernel killed
   * in it because it reached its memory limit: the count of its cgroup while it runs, or 1 if it
   * stopped because the kernel killed its init. A start creates a new cgroup, so the count
   * restarts at 0.
   */
  const outOfMemoryKills = Effect.fn("RemoteExecutor.containerOutOfMemoryKills")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    spec: ContainerSpec,
  ) {
    const fields = containerFields(shell, spec);
    yield* Effect.annotateCurrentSpan(fields);
    const events = yield* commands.run(operation, shell, "sh", [
      "-c",
      MEMORY_EVENTS_SCRIPT,
      "sh",
      spec.settings.runtime,
      spec.name,
    ]);
    const container = yield* decodeContainerId(CONTAINER_LINE.exec(events)?.[1]).pipe(
      Effect.mapError((cause) =>
        ExecutorOperationError.make({
          operation,
          message: "The container runtime didn't print the container's ID",
          cause,
        }),
      ),
    );
    const count = OOM_KILL_LINE.exec(events)?.[1];
    if (count === undefined)
      return yield* ExecutorOperationError.make({
        operation,
        message: "The container runtime returned no OOM counter",
        cause: new Error("missing oom_kill"),
      });
    const kills = Number(count);
    if (kills === 0)
      yield* Effect.logDebug("The kernel killed no process in the container", {
        ...fields,
        containerId: container,
      });
    else
      yield* Effect.logWarning("The kernel killed processes in the container for memory", {
        ...fields,
        containerId: container,
        kills,
        memoryMib: spec.settings.limits.memoryMib,
      });
    return { container, kills };
  });

  /** Tracks kills across container restarts and records them before removal. */
  const trackMemory = Effect.fn("RemoteExecutor.trackContainerMemory")(function* (
    shell: RemoteHost,
    spec: ContainerSpec,
  ) {
    const fields = containerFields(shell, spec);
    yield* Effect.annotateCurrentSpan(fields);
    const recorder = yield* Ref.make(Option.none<Sink["outOfMemory"]>());
    // A start gives the container a new cgroup whose count restarts at 0, so the kernel logs
    // keep the only trace of the processes killed before it, a killed init included.
    const starts = yield* Ref.make(0);
    const killedInits = yield* Ref.make(0);
    const recordKills = Effect.fn("RemoteExecutor.recordContainerOutOfMemoryKills")(
      function* () {
        yield* Effect.annotateCurrentSpan(fields);
        const record = yield* Ref.get(recorder);
        if (Option.isNone(record))
          return yield* Effect.logDebug(
            "No launch ran in the container, so its out-of-memory kills aren't read",
            fields,
          );
        const { container, kills: counted } = yield* outOfMemoryKills("cleanup", shell, spec);
        const kills = counted + (yield* Ref.get(killedInits));
        const started = yield* Ref.get(starts);
        if (kills === 0 && started === 0)
          return yield* Effect.logDebug("The kernel killed no process in the container", fields);
        const read = yield* readKilledProcesses(
          commands,
          shell,
          spec.settings.runtime,
          spec.name,
          container,
        );
        const processes = Option.getOrElse(read, () => []);
        if (processes.length < kills)
          yield* Effect.logWarning("Kernel OOM details are incomplete", {
            ...fields,
            container,
            kills,
            identified: processes.length,
          });
        const recorded = Math.max(kills, processes.length);
        if (recorded === 0)
          return yield* Effect.logInfo(
            Option.isNone(read)
              ? "The kernel logs are unreadable, so no process killed in the container before its starts is recorded"
              : "The kernel logs name no process killed in the container before its starts",
            { ...fields, container, starts: started },
          );
        if (processes.length > MAX_KILLED_PROCESSES)
          yield* Effect.logWarning("Recording only the first killed processes", {
            ...fields,
            container,
            identified: processes.length,
            kept: MAX_KILLED_PROCESSES,
          });
        yield* record.value(
          ContainerOutOfMemoryKills.make({
            container,
            kills: recorded,
            processes: processes.slice(0, MAX_KILLED_PROCESSES),
            memoryMib: spec.settings.limits.memoryMib,
          }),
        );
      },
      Effect.tapError((error) =>
        Effect.logWarning(
          "Could not record the processes the kernel killed in the Attempt's container",
          { ...fields, errorTag: error._tag, message: String(error) },
        ),
      ),
      Effect.ignore,
    );
    return {
      recordKills,
      recordTo: (record: Sink["outOfMemory"]) => Ref.set(recorder, Option.some(record)),
      ensureRunning: ensureRunning("cleanup", shell, spec).pipe(
        Effect.tap((state) =>
          state === "running"
            ? Effect.void
            : Effect.andThen(
                Ref.update(starts, (n) => n + 1),
                state === "startedAfterOomKill"
                  ? Ref.update(killedInits, (n) => n + 1)
                  : Effect.void,
              ),
        ),
      ),
    };
  });

  /**
   * Removes the containers of `scope` on the machine of `shell` whose process label is not in
   * `kept`, with their temporary directories, and the temporary directories of `scope` in
   * `workerDirectory` that no container uses. Returns the container names removed, and the
   * temporary directories it kept because another runtime, store, or App can still use them. Fails
   * and removes no directory if the runtime no longer reaches the store of `scope`.
   */
  const sweep = Effect.fn("RemoteExecutor.sweepContainers")(function* (
    shell: RemoteHost,
    scope: ContainerScope,
    worker: WorkerName,
    workerDirectory: string,
    kept: ReadonlySet<string>,
  ) {
    const { instance, instanceId, runtime } = scope;
    yield* Effect.annotateCurrentSpan({ host: shell.destination, worker, ...scope });
    // Listed before the containers, so a container that starts in between keeps its directory.
    const { present, unverifiable } = yield* temporaryDirectories.list(
      shell,
      workerDirectory,
      scope,
    );
    const listed = yield* commands
      .run("cleanup", shell, runtime, [
        "ps",
        "--all",
        "--filter",
        `label=${INSTANCE_LABEL}=${instance}`,
        "--filter",
        `label=${INSTANCE_ID_LABEL}=${instanceId}`,
        "--format",
        LIST_FORMAT,
      ])
      .pipe(Effect.flatMap(parseListing));
    const removed = listed.filter(({ owner }) => !kept.has(owner));
    const left = removed.map(({ name }) => name);
    if (left.length === 0)
      yield* Effect.logDebug("No earlier process left a container on the Worker's machine", {
        worker,
        host: shell.destination,
        instanceId,
        running: listed.length,
      });
    else {
      yield* commands.run("cleanup", shell, runtime, ["rm", "--force", "--volumes", ...left]);
      yield* Effect.logInfo("Removed the containers an earlier process left on the machine", {
        worker,
        host: shell.destination,
        instanceId,
        containers: left.join(","),
      });
    }
    // Without this, a list or a removal in another store passes for one in the store of `scope`.
    yield* confirmStore(commands, "cleanup", shell, scope);
    yield* temporaryDirectories.sweep(shell, worker, {
      workerDirectory,
      scope,
      present,
      removed,
      kept: listed.filter(({ owner }) => kept.has(owner)),
    });
    return { removed: left, unverifiable };
  });

  /** Records that the checkout of `marker` is mounted in a container, before any container starts. */
  const mark = Effect.fn("RemoteExecutor.markContainerCheckout")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    marker: string,
  ) {
    yield* Effect.annotateCurrentSpan({ host: shell.destination, marker });
    yield* commands.run(operation, shell, "sh", ["-c", MARK_SCRIPT, "sh", marker]);
  });

  /** Returns whether a container has had the checkout of `marker` mounted. */
  const marked = Effect.fn("RemoteExecutor.isContainerCheckout")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    marker: string,
  ) {
    yield* Effect.annotateCurrentSpan({ host: shell.destination, marker });
    const inspected = yield* commands.inspect(operation, shell, "test", ["-f", marker]);
    if (inspected.exitCode === 0) return true;
    if (inspected.exitCode === 1) return false;
    return yield* ExecutorOperationError.make({
      operation,
      message: "Can't inspect whether a container had the checkout",
      cause: new Error(inspected.stderr.trim() || `test exited with code ${inspected.exitCode}`),
    });
  });

  return {
    start,
    trackMemory,
    stopChildren,
    sweep,
    remove,
    temporaryDirectoryOf: temporaryDirectories.directoryOf,
    mark,
    marked,
    prepareCaches,
  };
});

/** See `containersFor`. */
export type Containers = Effect.Success<ReturnType<typeof containersFor>>;
