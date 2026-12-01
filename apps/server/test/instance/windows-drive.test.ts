import { Option } from "effect";
import { assert, describe, it } from "@effect/vitest";
import { windowsDriveMount } from "../../src/instance/windows-drive.ts";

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
});
