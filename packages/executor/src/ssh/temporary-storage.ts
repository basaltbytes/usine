import { Effect } from "effect";
import { WorkerCapabilityError } from "../executor.ts";
import type { RemoteCommands } from "../remote/commands.ts";
import type { ContainerRuntime } from "../remote/runtime.ts";
import { TEMPORARY_DIRECTORIES } from "../remote/temporary-directory.ts";
import type { SshMachine } from "./model.ts";

/**
 * A script that prints `exec` if a program in the directory `$1` runs, or else `noexec`, then the
 * mount options of its filesystem, or an empty line if `findmnt` is missing. Creates the
 * directory if it's missing.
 */
const STORAGE_SCRIPT = String.raw`
set -eu
(umask 077 && mkdir -p "$1")
probe=$(mktemp -d "$1/.probe-XXXXXX")
trap 'rm -rf "$probe"' EXIT
printf '#!/bin/sh\n' > "$probe/program"
chmod 0700 "$probe/program"
if "$probe/program" 2>/dev/null; then echo exec; else echo noexec; fi
findmnt --noheadings --output OPTIONS --target "$1" 2>/dev/null || echo
`.trim();

/**
 * Checks that programs run from the filesystem that holds the `/tmp` of each Attempt container,
 * since a bind mount can't lift its `noexec`. Logs which of `nosuid` and `nodev` the mount lacks:
 * Podman adds both, and Docker takes the options of that filesystem.
 */
export const verifyTemporaryStorage = Effect.fn("SshExecutor.verifyTemporaryStorage")(function* (
  commands: RemoteCommands,
  machine: SshMachine,
  runtime: ContainerRuntime,
  operation: "preflight" | "prepare",
) {
  const worker = machine.address.name;
  const directory = `${machine.workerDirectory}/${TEMPORARY_DIRECTORIES}`;
  const fields = { worker, host: machine.shell.destination, operation, directory, runtime };
  yield* Effect.annotateCurrentSpan(fields);
  const gap = (message: string, cause: string) =>
    Effect.logWarning(message, { ...fields, cause }).pipe(
      Effect.andThen(
        WorkerCapabilityError.make({
          worker,
          capability: "container",
          message,
          cause: new Error(cause),
        }),
      ),
    );
  const read = yield* commands.inspect(operation, machine.shell, "sh", [
    "-c",
    STORAGE_SCRIPT,
    "sh",
    directory,
  ]);
  const [execution, options = ""] = read.stdout.split("\n").map((line) => line.trim());
  if (read.exitCode !== 0 || (execution !== "exec" && execution !== "noexec"))
    return yield* gap(
      `Can't check the storage of the attempts' /tmp at ${directory} on SSH worker "${worker}"`,
      read.stderr.trim() || `exit code ${read.exitCode}`,
    );
  if (execution === "noexec")
    return yield* gap(
      `Programs can't run from ${directory} on SSH worker "${worker}", so an attempt can't run them from /tmp. Mount its filesystem without noexec, or move the worker's root to another filesystem.`,
      options || "a program in the directory didn't run",
    );
  const set = options.split(",");
  yield* Effect.logInfo("Programs run from the storage of the attempts' /tmp", {
    ...fields,
    options: options || "unknown",
    missing:
      runtime === "podman" || options === ""
        ? ""
        : ["nosuid", "nodev"].filter((option) => !set.includes(option)).join(","),
  });
});
