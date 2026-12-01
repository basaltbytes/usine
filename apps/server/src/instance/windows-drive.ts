import type { InstanceDirectory } from "@usine/core/instance";
import { type Brand, Effect, FileSystem, Option, Schema } from "effect";

/** A mount of a Windows drive in WSL, such as `C:\` at `/mnt/c`. */
export interface WindowsDriveMount {
  readonly mountPoint: string;
  /** The mount source, such as `C:\`. */
  readonly source: string;
}

/**
 * The instance folder is on a Windows drive that WSL mounts, where file modes don't hold and
 * SQLite's WAL mode and locks aren't safe.
 */
export class WindowsDriveInstanceError extends Schema.TaggedError<
  WindowsDriveInstanceError,
  Brand.Brand<"@usine/server/instance/windows-drive/WindowsDriveInstanceError">
>("@usine/server/WindowsDriveInstanceError")("WindowsDriveInstanceError", {
  directory: Schema.String,
  mountPoint: Schema.String,
  source: Schema.String,
}) {}

interface Mount {
  readonly mountPoint: string;
  readonly type: string;
  readonly source: string;
  readonly superOptions: string;
}

const WINDOWS_DRIVE_SOURCE = /^[A-Za-z]:(\\|$)/u;

/** Decodes the octal escapes of mountinfo, such as `\040` for a space. */
const unescape = (field: string): string =>
  field.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/** Parses one line of `/proc/<pid>/mountinfo`, as described in `proc_pid_mountinfo(5)`. */
const parseMount = (line: string): Option.Option<Mount> => {
  const fields = line.split(" ");
  const separator = fields.indexOf("-", 6);
  const mountPoint = fields[4];
  const type = fields[separator + 1];
  const source = fields[separator + 2];
  if (separator < 0 || mountPoint === undefined || type === undefined || source === undefined) {
    return Option.none();
  }
  return Option.some({
    mountPoint: unescape(mountPoint),
    type,
    source: unescape(source),
    superOptions: fields[separator + 3] ?? "",
  });
};

const contains = (mountPoint: string, directory: string): boolean =>
  mountPoint === "/" ||
  directory === mountPoint ||
  directory.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`);

const isWindowsDrive = ({ type, source, superOptions }: Mount): boolean =>
  type === "drvfs" ||
  superOptions.split(/[,;]/u).includes("aname=drvfs") ||
  WINDOWS_DRIVE_SOURCE.test(source);

/**
 * Returns the Windows drive mount that contains `directory`, given the contents of
 * `/proc/self/mountinfo`, or `None` if the mount that contains it is another filesystem.
 *
 * @param directory An absolute path without symlinks.
 */
export const windowsDriveMount = (
  mountinfo: string,
  directory: string,
): Option.Option<WindowsDriveMount> => {
  let containing: Mount | undefined;
  for (const line of mountinfo.split("\n")) {
    const mount = Option.getOrUndefined(parseMount(line));
    if (mount === undefined || !contains(mount.mountPoint, directory)) continue;
    // A later line at the same mount point is mounted on top of the earlier one.
    if (containing === undefined || mount.mountPoint.length >= containing.mountPoint.length) {
      containing = mount;
    }
  }
  return containing !== undefined && isWindowsDrive(containing)
    ? Option.some({ mountPoint: containing.mountPoint, source: containing.source })
    : Option.none();
};

/**
 * Fails with `WindowsDriveInstanceError` if `directory` is on a Windows drive that WSL mounts.
 * Reads `/proc/self/mountinfo` on Linux only, and passes if it can't be read.
 */
export const refuseWindowsDriveInstance = Effect.fn("Server.refuseWindowsDriveInstance")(function* (
  directory: InstanceDirectory,
) {
  if (process.platform !== "linux") return;
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory });
  const fileSystem = yield* FileSystem.FileSystem;
  const mountinfo = yield* fileSystem.readFileString("/proc/self/mountinfo").pipe(
    Effect.tapError((error) =>
      Effect.logDebug("Could not read this process's mounts; usine skips the Windows drive check", {
        reason: error.message,
      }),
    ),
    Effect.option,
  );
  if (Option.isNone(mountinfo)) return;
  const realDirectory = yield* fileSystem
    .realPath(directory)
    .pipe(Effect.orElseSucceed(() => directory));
  const mount = windowsDriveMount(mountinfo.value, realDirectory);
  if (Option.isNone(mount)) return;
  yield* Effect.logWarning("Instance folder is on a Windows drive; usine up refuses to start", {
    instanceDirectory: directory,
    mountPoint: mount.value.mountPoint,
    source: mount.value.source,
  });
  return yield* WindowsDriveInstanceError.make({ directory, ...mount.value });
});
