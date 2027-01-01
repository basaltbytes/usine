import type { InstanceDirectory } from "@usine/core/instance";
import { Config, Effect, FileSystem, Option } from "effect";
import { VolatileInstanceDirectoryError } from "../cli.ts";
import { volatileRoot, volatileRoots } from "../path.ts";
import { refuseWindowsDriveInstance } from "./windows-drive.ts";

const refuseVolatileInstance = Effect.fn("Server.refuseVolatileInstance")(function* (
  directory: InstanceDirectory,
  allowVolatileInstance: boolean,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (path: string) =>
    fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const realDirectory = yield* realPath(directory);
  const tempDirectory = yield* Config.String("TMPDIR").pipe(Config.option, Effect.orDie);
  const listedRoots = volatileRoots(tempDirectory);
  // A root can be a symlink, such as a macOS `$TMPDIR` under `/var`, which links to `/private/var`.
  const realRoots = yield* Effect.forEach(listedRoots, realPath);
  const roots = [...new Set([...listedRoots, ...realRoots])];
  const root = Option.orElse(volatileRoot(directory, roots), () =>
    volatileRoot(realDirectory, roots),
  );
  if (Option.isNone(root)) return;
  if (!allowVolatileInstance) {
    return yield* VolatileInstanceDirectoryError.make({ directory, root: root.value });
  }
  yield* Effect.logWarning(
    "Instance folder sits under a volatile path; its runtime store is the only copy of run history",
    { instanceDirectory: directory, root: root.value },
  );
});

/**
 * Refuses an instance folder that `usine up` can't run in safely: one under a volatile path,
 * unless `allowVolatileInstance` is set, or one on a Windows drive that WSL mounts.
 * `usine up` runs it before it takes the instance lock, so a refused folder stays untouched.
 */
export const admitInstanceDirectory = Effect.fn("Server.admitInstanceDirectory")(function* (
  directory: InstanceDirectory,
  allowVolatileInstance: boolean,
  platform: NodeJS.Platform = process.platform,
) {
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory });
  yield* refuseVolatileInstance(directory, allowVolatileInstance);
  yield* refuseWindowsDriveInstance(directory, platform);
});
