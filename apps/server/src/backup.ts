import type { InstanceDirectory } from "@usine/core/instance";
import { backup as backupDatabase } from "@usine/engine/local-sqlite";
import { Console, Effect, Path } from "effect";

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
