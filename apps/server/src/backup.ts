import type { InstanceDirectory } from "@usine/core/instance";
import { backup as backupDatabase } from "@usine/engine/local-sqlite";
import { Console, DateTime, Effect, Option, Path } from "effect";

/**
 * Returns the name of a backup in `.usine/backups/`, such as `runtime-20270101T093000Z-1.0.0.sqlite`.
 *
 * @param writer - The version that wrote the store, which its migrations match. The name has no version
 *   when it's `None`.
 */
export const storeBackupName = (now: DateTime.Utc, writer: Option.Option<string>): string => {
  const stamp = DateTime.formatIso(now)
    .replace(/[-:]/gu, "")
    .replace(/\.\d+Z$/u, "Z");
  return `${["runtime", stamp, ...Option.toArray(writer)].join("-")}.sqlite`;
};

export const backedUp = (destination: string) => `Backed up the runtime store to ${destination}`;

export const alreadyBackedUp = (path: string) =>
  `The runtime store is already backed up to ${path}`;

/** Copies the instance's runtime database to `output`. */
export const backup = Effect.fn("Cli.backup")(function* (
  directory: InstanceDirectory,
  output: string,
) {
  const path = yield* Path.Path;
  const destination = path.resolve(output);
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory, destination });
  yield* backupDatabase(directory, destination);
  yield* Console.log(backedUp(destination));
});
