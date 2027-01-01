import type { InstanceDirectory } from "@usine/core/instance";
import { backup as backupDatabase } from "@usine/engine/local-sqlite";
import { Console, DateTime, Effect, Path } from "effect";

/** Returns the UTC time in the name of a backup in `.usine/backups/`, such as `20270101T093000Z`. */
export const backupStamp = (now: DateTime.Utc): string =>
  DateTime.formatIso(now)
    .replace(/[-:]/gu, "")
    .replace(/\.\d+Z$/u, "Z");

/** Copies the instance's runtime database to `output`. */
export const backup = Effect.fn("Cli.backup")(function* (
  directory: InstanceDirectory,
  output: string,
) {
  const path = yield* Path.Path;
  const destination = path.resolve(output);
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory, destination });
  yield* backupDatabase(directory, destination);
  yield* Console.log(`Backed up the runtime store to ${destination}`);
});
