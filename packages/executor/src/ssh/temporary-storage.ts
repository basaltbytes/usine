import { Effect } from "effect";
import { WorkerCapabilityError } from "../executor.ts";
import type { RemoteCommands } from "../remote/commands.ts";
import { TEMPORARY_DIRECTORIES } from "../remote/temporary-directory.ts";
import type { SshMachine } from "./model.ts";

/**
 * A script that prints `exec` if a program in the directory `$1` runs, or else `noexec`. Creates
 * the directory if it's missing.
 */
const STORAGE_SCRIPT = String.raw`
set -eu
(umask 077 && mkdir -p "$1")
probe=$(mktemp -d "$1/.probe-XXXXXX")
trap 'rm -rf "$probe"' EXIT
printf '#!/bin/sh\necho exec\n' > "$probe/program"
chmod 0700 "$probe/program"
"$probe/program" || echo noexec
`.trim();

/** Checks that programs run from the filesystem that holds the `/tmp` of each container. */
export const verifyTemporaryStorage = Effect.fn("SshExecutor.verifyTemporaryStorage")(function* (
  commands: RemoteCommands,
  machine: SshMachine,
  operation: "preflight" | "prepare",
) {
  const worker = machine.address.name;
  const directory = `${machine.workerDirectory}/${TEMPORARY_DIRECTORIES}`;
  const fields = { worker, host: machine.shell.destination, operation, directory };
  yield* Effect.annotateCurrentSpan(fields);
  const read = yield* commands.inspect(operation, machine.shell, "sh", [
    "-c",
    STORAGE_SCRIPT,
    "sh",
    directory,
  ]);
  const execution = read.stdout.trim();
  if (read.exitCode === 0 && execution === "exec")
    return yield* Effect.logInfo("Programs run from the storage of the containers' /tmp", fields);
  const message =
    read.exitCode === 0 && execution === "noexec"
      ? `Programs can't run from ${directory} on SSH worker "${worker}", so an attempt can't run them. Mount its filesystem without noexec, or move the worker's root to another filesystem.`
      : `Can't check the storage of the attempts' /tmp at ${directory} on SSH worker "${worker}"`;
  const cause = read.stderr.trim() || `exit code ${read.exitCode}, output ${execution}`;
  yield* Effect.logWarning(message, { ...fields, cause });
  return yield* WorkerCapabilityError.make({
    worker,
    capability: "container",
    message,
    cause: new Error(cause),
  });
});
