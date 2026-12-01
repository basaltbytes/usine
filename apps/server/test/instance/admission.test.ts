import { InstanceDirectory } from "@usine/core/instance";
import { ConfigProvider, Effect, FileSystem } from "effect";
import { assert, describe, it } from "@effect/vitest";
import { VolatileInstanceDirectoryError } from "../../src/cli.ts";
import { admitInstanceDirectory } from "../../src/instance/admission.ts";
import { WindowsDriveInstanceError } from "../../src/instance/windows-drive.ts";

const ROOT = "61 1 8:48 / / rw,relatime shared:1 - ext4 /dev/sdd rw,discard,errors=remount-ro";
const WSL2_DRIVE =
  "95 61 0:61 / /mnt/c rw,noatime shared:52 - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5";

const ON_WINDOWS_DRIVE = new Set(["/home/me/usine", "/tmp/usine"]);

/** A filesystem whose mount table has a WSL2 drive at `/mnt/c`, where the test folders resolve. */
const onWindowsDrive = FileSystem.layerNoop({
  readFileString: () => Effect.succeed([ROOT, WSL2_DRIVE].join("\n")),
  realPath: (path) => Effect.succeed(ON_WINDOWS_DRIVE.has(path) ? "/mnt/c/Users/me/usine" : path),
});

describe("admitInstanceDirectory", () => {
  it.effect("refuses a folder on a Windows drive", () =>
    Effect.gen(function* () {
      const directory = InstanceDirectory.make("/home/me/usine");
      const error = yield* admitInstanceDirectory(directory, false, "linux").pipe(
        Effect.flip,
        Effect.provide(onWindowsDrive),
      );
      assert.instanceOf(error, WindowsDriveInstanceError);
      assert.strictEqual(error.directory, directory);
    }),
  );

  it.effect("refuses a volatile folder before it checks for a Windows drive", () =>
    Effect.gen(function* () {
      const error = yield* admitInstanceDirectory(
        InstanceDirectory.make("/tmp/usine"),
        false,
        "linux",
      ).pipe(Effect.flip, Effect.provide(onWindowsDrive));
      assert.instanceOf(error, VolatileInstanceDirectoryError);
      assert.strictEqual(error.root, "/tmp");
    }),
  );

  it.effect("still refuses a Windows drive when a volatile folder is allowed", () =>
    Effect.gen(function* () {
      const error = yield* admitInstanceDirectory(
        InstanceDirectory.make("/tmp/usine"),
        true,
        "linux",
      ).pipe(Effect.flip, Effect.provide(onWindowsDrive));
      assert.instanceOf(error, WindowsDriveInstanceError);
    }),
  );

  it.effect("refuses a folder under the real path of a symlinked $TMPDIR", () =>
    Effect.gen(function* () {
      // macOS: `$TMPDIR` is under `/var`, and `process.cwd()` returns the path under `/private/var`.
      const links = new Map([["/home/me/tmp-link", "/srv/tmp-real"]]);
      const error = yield* admitInstanceDirectory(
        InstanceDirectory.make("/srv/tmp-real/usine"),
        false,
        "darwin",
      ).pipe(
        Effect.flip,
        Effect.provide(
          FileSystem.layerNoop({ realPath: (path) => Effect.succeed(links.get(path) ?? path) }),
        ),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ TMPDIR: "/home/me/tmp-link" }),
        ),
      );
      assert.instanceOf(error, VolatileInstanceDirectoryError);
      assert.strictEqual(error.root, "/srv/tmp-real");
    }),
  );

  it.effect("admits a folder in the Linux filesystem", () =>
    admitInstanceDirectory(InstanceDirectory.make("/home/me/usine"), false, "linux").pipe(
      Effect.provide(
        FileSystem.layerNoop({
          readFileString: () => Effect.succeed(ROOT),
          realPath: (path) => Effect.succeed(path),
        }),
      ),
    ),
  );
});
