import { InstanceDirectory } from "@usine/core/instance";
import { Effect, FileSystem, Option } from "effect";
import { assert, describe, it } from "@effect/vitest";
import {
  refuseWindowsDriveInstance,
  WindowsDriveInstanceError,
  windowsDriveMount,
} from "../../src/instance/windows-drive.ts";

const ROOT = "61 1 8:48 / / rw,relatime shared:1 - ext4 /dev/sdd rw,discard,errors=remount-ro";
const WSL2_DRIVE =
  "95 61 0:61 / /mnt/c rw,noatime shared:52 - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5";
const WSL1_DRIVE = "12 1 0:13 / /mnt/c rw,noatime - drvfs C: rw,case=off";

const mount = (mountinfo: ReadonlyArray<string>, directory: string) =>
  Option.getOrUndefined(windowsDriveMount(mountinfo.join("\n"), directory));

describe("Windows drive detection", () => {
  it("matches a folder on a drive that WSL2 or WSL1 mounts", () => {
    assert.deepStrictEqual(mount([ROOT, WSL2_DRIVE], "/mnt/c/Users/me/usine"), {
      mountPoint: "/mnt/c",
      source: "C:\\",
    });
    assert.deepStrictEqual(mount([ROOT, WSL1_DRIVE], "/mnt/c/Users/me/usine"), {
      mountPoint: "/mnt/c",
      source: "C:",
    });
  });

  it("doesn't match a folder in the Linux filesystem", () => {
    assert.isUndefined(mount([ROOT, WSL2_DRIVE], "/home/me/usine-instance"));
  });

  it("matches a mount point only at a path boundary", () => {
    const cache = "96 61 8:64 / /mnt/cache rw,relatime - ext4 /dev/sde rw";
    assert.isUndefined(mount([ROOT, WSL2_DRIVE, cache], "/mnt/cache/usine"));
    assert.isUndefined(mount([ROOT, WSL2_DRIVE], "/mnt/cache/usine"));
  });

  it("uses the longest mount point that contains the folder", () => {
    const data = "97 95 8:80 / /mnt/c/data rw,relatime - ext4 /dev/sdf rw";
    assert.isUndefined(mount([ROOT, WSL2_DRIVE, data], "/mnt/c/data/usine"));
    assert.isDefined(mount([ROOT, WSL2_DRIVE, data], "/mnt/c/other/usine"));
  });

  it("decodes escaped mount points and matches a folder equal to its mount point", () => {
    const spaced =
      "98 61 0:62 / /mnt/my\\040drive rw,noatime - 9p D:\\134 rw,aname=drvfs;path=D:\\;uid=1000";
    assert.deepStrictEqual(mount([ROOT, spaced], "/mnt/my drive/usine"), {
      mountPoint: "/mnt/my drive",
      source: "D:\\",
    });
    assert.deepStrictEqual(mount([ROOT, WSL2_DRIVE], "/mnt/c"), {
      mountPoint: "/mnt/c",
      source: "C:\\",
    });
  });

  it("matches each Windows drive rule on its own", () => {
    const uncShare =
      "99 61 0:63 / /mnt/share rw,noatime - 9p \\134\\134server\\134share rw,aname=drvfs;path=UNC\\server\\share;uid=1000";
    assert.deepStrictEqual(mount([ROOT, uncShare], "/mnt/share/usine"), {
      mountPoint: "/mnt/share",
      source: "\\\\server\\share",
    });
    const wsl1Share = "13 1 0:14 / /mnt/share rw,noatime - drvfs \\134\\134server\\134share rw";
    assert.deepStrictEqual(mount([ROOT, wsl1Share], "/mnt/share/usine"), {
      mountPoint: "/mnt/share",
      source: "\\\\server\\share",
    });
    const driveSource = "100 61 0:64 / /mnt/d rw,noatime - 9p D:\\134 rw,trans=fd,rfd=5,wfd=5";
    assert.deepStrictEqual(mount([ROOT, driveSource], "/mnt/d/usine"), {
      mountPoint: "/mnt/d",
      source: "D:\\",
    });
  });

  it("uses the last mount at the same mount point", () => {
    const overmount = "101 95 8:80 / /mnt/c rw,relatime - ext4 /dev/sdf rw";
    assert.isUndefined(mount([ROOT, WSL2_DRIVE, overmount], "/mnt/c/usine"));
    assert.isDefined(mount([ROOT, overmount, WSL2_DRIVE], "/mnt/c/usine"));
  });
});

describe("refuseWindowsDriveInstance", () => {
  const directory = InstanceDirectory.make("/home/me/usine-instance");
  const fileSystem = (overrides: Partial<FileSystem.FileSystem>) => FileSystem.layerNoop(overrides);

  it.effect("refuses a folder whose real path is on a Windows drive", () =>
    Effect.gen(function* () {
      const error = yield* refuseWindowsDriveInstance(directory, "linux").pipe(
        Effect.flip,
        Effect.provide(
          fileSystem({
            readFileString: () => Effect.succeed([ROOT, WSL2_DRIVE].join("\n")),
            realPath: () => Effect.succeed("/mnt/c/Users/me/usine"),
          }),
        ),
      );
      assert.instanceOf(error, WindowsDriveInstanceError);
      assert.deepStrictEqual(
        { directory: error.directory, mountPoint: error.mountPoint, source: error.source },
        { directory, mountPoint: "/mnt/c", source: "C:\\" },
      );
    }),
  );

  it.effect("passes a folder in the Linux filesystem", () =>
    refuseWindowsDriveInstance(directory, "linux").pipe(
      Effect.provide(
        fileSystem({
          readFileString: () => Effect.succeed(ROOT),
          realPath: (path) => Effect.succeed(path),
        }),
      ),
    ),
  );

  it.effect("passes when the mount table can't be read", () =>
    refuseWindowsDriveInstance(directory, "linux").pipe(
      Effect.provide(fileSystem({ realPath: () => Effect.succeed("/mnt/c/usine") })),
    ),
  );

  it.effect("doesn't read the mount table off Linux", () =>
    refuseWindowsDriveInstance(directory, "darwin").pipe(
      Effect.provide(
        fileSystem({
          readFileString: () => Effect.die("read the mount table"),
          realPath: () => Effect.die("resolved the folder"),
        }),
      ),
    ),
  );
});
