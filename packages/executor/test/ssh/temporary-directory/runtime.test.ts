// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { RemoteHost } from "@usine/agents/child-host";
import { ContainerImage } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import { env, getgid, getuid } from "node:process";
import { ContainerRuntime } from "../../../src/remote/runtime.ts";
import { localContainers, localShell, OTHER_INSTANCE_ID } from "./support.ts";

/** The container runtime that the supervisor sandbox's suite runs on too. CI sets it. */
const configured = Schema.decodeUnknownOption(ContainerRuntime)(env.USINE_SANDBOX_TEST_RUNTIME);
const runtime = Option.getOrElse(configured, (): ContainerRuntime => "docker");
const BASE_IMAGE = env.USINE_SANDBOX_TEST_IMAGE ?? "docker.io/library/node:22-slim";
const IMAGE = ContainerImage.make("localhost/usine-temporary-directory-test:latest");

const MIB = 1024 ** 2;

/**
 * Writes 100 MiB to the file `$1`, then prints the container's `memory.current` before and after.
 * The write of a file on disk also fills the page cache, which `memory.current` counts and the
 * kernel frees when it needs memory, so `nocache` frees it first. It frees nothing of a RAM disk.
 */
const MEASURE_SCRIPT = String.raw`
set -e
cat /sys/fs/cgroup/memory.current
dd if=/dev/zero of="$1" bs=1M count=100 conv=fsync 2>/dev/null
dd if="$1" iflag=nocache count=0 2>/dev/null
cat /sys/fs/cgroup/memory.current
`.trim();

/** Leaves a directory without write permission in `/tmp`, as a Go module cache does. */
const LEAVE_READ_ONLY_SCRIPT =
  "mkdir -p /tmp/cache/module && touch /tmp/cache/module/file && chmod 0555 /tmp/cache/module";

describe.skipIf(Option.isNone(configured))("an attempt container's /tmp on a real runtime", () => {
  it.live(
    "is on disk, runs programs, starts empty, and goes with the container on each removal path",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Outside the system's temporary directory, which can be a RAM disk.
        const directory = yield* fs.makeTempDirectoryScoped({
          directory: homedir(),
          prefix: "usine-attempt-tmp-",
        });
        // The attempt image runs until it's removed, as the SSH user's ID.
        yield* fs.writeFileString(
          `${directory}/Dockerfile`,
          `FROM ${BASE_IMAGE}\nUSER ${getuid?.()}:${getgid?.()}\nENTRYPOINT []\nCMD ["sleep", "infinity"]\n`,
        );
        const built = yield* spawner.exitCode(
          ChildProcess.make(runtime, ["build", "--quiet", "--tag", IMAGE, directory]),
        );
        assert.strictEqual(built, 0);

        const shell = localShell({
          PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: homedir(),
          // The systemd user session, which rootless Podman needs to limit a container.
          ...Object.fromEntries(
            ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].flatMap((name) => {
              const value = env[name];
              return value === undefined ? [] : [[name, value]];
            }),
          ),
        });
        const local = yield* localContainers(shell, directory, runtime, IMAGE);
        const { commands, containers, nameOf, pathOf, start } = local;
        const run = (host: RemoteHost, script: string, ...args: ReadonlyArray<string>) =>
          commands.run("prepare", host, "sh", ["-c", script, "sh", ...args]);
        const growth = (host: RemoteHost, file: string) =>
          run(host, MEASURE_SCRIPT, file).pipe(
            Effect.map((output) => {
              const [before, after] = output.trim().split("\n").map(Number);
              assert(before !== undefined && after !== undefined);
              return (after - before) / MIB;
            }),
          );

        const first = "run/execute/1";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* start(first);
            const onDisk = yield* growth(host, "/tmp/file");
            assert.isBelow(onDisk, 20, "a file in /tmp doesn't stay in memory");
            const inMemory = yield* growth(host, "/dev/shm/file");
            assert.isAbove(inMemory, 90, "a file in /dev/shm stays in memory");
            const program = yield* run(host, "cp /bin/echo /tmp/program && /tmp/program ran");
            assert.strictEqual(program.trim(), "ran");
            const mode = yield* run(host, "stat -c %a /tmp");
            assert.strictEqual(mode.trim(), "1777");
            const mounted = (yield* run(host, "grep ' /tmp ' /proc/mounts")).split(" ")[3] ?? "";
            const source = yield* run(shell, 'findmnt -no OPTIONS --target "$1"', pathOf(first));
            const flags = (options: string) =>
              ["noexec", "nosuid", "nodev"].filter((flag) =>
                options.trim().split(",").includes(flag),
              );
            assert.deepStrictEqual(
              flags(mounted),
              runtime === "podman" ? ["nosuid", "nodev"] : flags(source),
              "Podman adds nosuid and nodev, and Docker takes the options of the source",
            );
            yield* run(host, LEAVE_READ_ONLY_SCRIPT);
          }),
        );
        const afterEnd = yield* fs.exists(pathOf(first));
        assert.isFalse(afterEnd, "the end of the Attempt removes the directory");

        const second = "run/execute/2";
        yield* Effect.scoped(
          Effect.gen(function* () {
            // A restart of the same Attempt replaces the container and its files.
            yield* fs.makeDirectory(`${pathOf(second)}/stale`, { recursive: true });
            const host = yield* start(second);
            const listed = yield* run(host, "ls -A /tmp");
            assert.strictEqual(listed, "", "/tmp is empty when an Attempt starts");
            yield* run(host, LEAVE_READ_ONLY_SCRIPT);
            yield* containers.remove(shell, nameOf(second), runtime, Option.some(pathOf(second)));
            const afterRemoval = yield* fs.exists(pathOf(second));
            assert.isFalse(afterRemoval, "a recovery's removal removes the directory");
          }),
        );

        const third = "run/execute/3";
        const neighbor = "run/execute/4";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* start(third);
            yield* run(host, LEAVE_READ_ONLY_SCRIPT);
            const other = yield* start(neighbor, "earlier", OTHER_INSTANCE_ID);
            yield* run(other, "touch /tmp/file");
            yield* fs.makeDirectory(pathOf("without/container/1"));
            // A later process holds none of the directories.
            const later = yield* localContainers(shell, directory, runtime, IMAGE);
            yield* later.sweep("earlier");
            const kept = yield* fs.readDirectory(`${pathOf(third)}/..`);
            assert.deepStrictEqual(
              kept,
              [pathOf(third).split("/").at(-1)],
              "a sweep keeps a used directory",
            );
            const removed = yield* later.sweep("later");
            assert.deepStrictEqual(removed, [nameOf(third)]);
            const afterSweep = yield* fs.exists(pathOf(third));
            assert.isFalse(afterSweep, "a later process's sweep removes the directory");
            const files = yield* run(other, "ls -A /tmp");
            assert.strictEqual(files.trim(), "file", "another instance keeps container and files");
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        Effect.timeout("170 seconds"),
      ),
    180_000,
  );
});
