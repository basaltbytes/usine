import type { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { RunReader } from "@usine/engine/run-reader";
import { Effect, FileSystem, Option, Schema } from "effect";
import { type InstanceFiles, instanceFiles, ProcessId } from "./record.ts";

/** The Runs whose Attempts the process `pid` left open when it stopped. */
const LeftAttempts = Schema.fromJsonString(
  Schema.Struct({ pid: ProcessId, runs: Schema.Array(RunId) }),
);

/**
 * Leaves the Runs with an unfinished Attempt for the command that stops the server `pid`, when the
 * scope closes. Acquire it before the runtime, so that the count is read after the runtime closed
 * and nothing changes it. A process that is killed leaves no count.
 */
export const leaveUnfinished = Effect.fn("Instance.leaveUnfinished")(function* (
  directory: InstanceDirectory,
  pid: ProcessId,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const reader = yield* RunReader;
  const path = instanceFiles(directory).unfinished;
  yield* Effect.annotateCurrentSpan({ pid, path });
  const leave = Effect.gen(function* () {
    const open = yield* reader.list({ closedLimit: 0 });
    const runs = open.flatMap(({ attempts, run }) =>
      attempts.some(({ outcome }) => Option.isNone(outcome)) ? [run.id] : [],
    );
    const left = yield* Schema.encodeEffect(LeftAttempts)({ pid, runs });
    yield* fileSystem.writeFileString(path, left, { mode: 0o600 });
    yield* Effect.logInfo("Unfinished attempts stay for the next start", { pid, runs });
  }).pipe(
    Effect.withSpan("Instance.writeUnfinished", { attributes: { pid, path } }),
    Effect.catch((error) =>
      Effect.logWarning("Could not leave the count of the unfinished attempts", {
        pid,
        path,
        errorTag: error._tag,
        reason: error.message,
      }),
    ),
  );
  yield* Effect.acquireRelease(
    // An earlier process, or this one's setup mode, left it.
    fileSystem.remove(path, { force: true }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove the count of an earlier stop", {
          pid,
          path,
          reason: error.message,
        }),
      ),
    ),
    () => leave,
  );
});

/**
 * Returns the Runs whose Attempts the exited process `pid` left unfinished, or `None` if it left no
 * readable count, as after `SIGKILL` or from a release that leaves none.
 */
export const readUnfinished = Effect.fn("Instance.readUnfinished")(function* (
  files: InstanceFiles,
  pid: ProcessId,
) {
  const path = files.unfinished;
  yield* Effect.annotateCurrentSpan({ pid, path });
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(path).pipe(
    Effect.flatMap((contents) =>
      Schema.decodeEffect(LeftAttempts)(contents, { onExcessProperty: "error" }),
    ),
    Effect.map((left) => (left.pid === pid ? Option.some(left.runs) : Option.none())),
    Effect.catch((error) =>
      Effect.logInfo("The stopped process left no readable count of its unfinished attempts", {
        pid,
        path,
        reason: error.message,
      }).pipe(Effect.as(Option.none<ReadonlyArray<RunId>>())),
    ),
  );
});
