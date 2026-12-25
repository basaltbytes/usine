// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { ContainerImage } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { readStore } from "../../../src/remote/store.ts";
import type { SshMachine } from "../../../src/ssh/model.ts";
import { verifyTemporaryStorage } from "../../../src/ssh/temporary-storage.ts";
import { ADDRESS, capturedLogs, INSTANCE_ID } from "../support.ts";
import { INSTANCE, localContainers, localShell, OTHER_INSTANCE_ID } from "./support.ts";

const IMAGE = ContainerImage.make("test-image");

/** The programs that the scripts and the fake CLI run. A runtime on this machine isn't one. */
const TOOLS = ["cat", "chmod", "dirname", "env", "find", "mkdir", "mktemp", "node", "rm", "sh"];

/** Sets up the real scripts on this machine, with a CLI that keeps its containers as files. */
const stand = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-attempt-tmp-" });
  const store = `${directory}/containers`;
  // The store of the Docker daemon that the current context selects.
  const context = `${directory}/docker-context`;
  yield* fs.makeDirectory(`${directory}/bin`);
  yield* fs.makeDirectory(store);
  yield* fs.symlink(store, context);
  for (const tool of TOOLS)
    for (const path of (env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":")) {
      if (!(yield* fs.exists(`${path}/${tool}`))) continue;
      yield* fs.symlink(`${path}/${tool}`, `${directory}/bin/${tool}`);
      break;
    }
  yield* fs.copyFile(
    fileURLToPath(new URL("../../fixtures/container-store.cjs", import.meta.url)),
    `${directory}/bin/docker`,
  );
  yield* fs.chmod(`${directory}/bin/docker`, 0o755);
  yield* fs.copyFile(`${directory}/bin/docker`, `${directory}/bin/container-cli`);
  const shell = localShell({
    PATH: `${directory}/bin`,
    HOME: directory,
    USINE_TEST_CONTAINERS: context,
  });
  // Podman keeps its containers apart from Docker's.
  yield* fs.makeDirectory(`${directory}/podman-containers`);
  yield* fs.writeFileString(
    `${directory}/bin/podman`,
    '#!/bin/sh\nUSINE_TEST_CONTAINERS="$HOME/podman-containers" exec docker "$@"\n',
    { mode: 0o755 },
  );
  const process = localContainers(shell, directory, "docker", IMAGE);
  const modeOf = (path: string) =>
    fs.stat(path).pipe(Effect.map(({ mode }) => (mode & 0o7777).toString(8)));
  /** Replaces `tool` in the scripts with the shell script `body`. */
  const replaceTool = Effect.fnUntraced(function* (tool: string, body: string) {
    yield* fs.remove(`${directory}/bin/${tool}`);
    yield* fs.writeFileString(`${directory}/bin/${tool}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  });
  const otherStore = `${directory}/other-containers`;
  yield* fs.makeDirectory(otherStore);
  /** Selects the Docker daemon whose containers are in `target`, as `docker context use` does. */
  const useDaemon = (target: string) =>
    fs.remove(context).pipe(Effect.andThen(fs.symlink(target, context)));
  /** Adds a container of `INSTANCE_ID` that `owner` started for `attempt`. */
  const addContainer = (name: string, attempt: string, directoryLabel: string, owner = "earlier") =>
    fs.writeFileString(
      `${store}/${name}`,
      jsonKey({
        labels: {
          "dev.usine.instance": INSTANCE,
          "dev.usine.instance-id": INSTANCE_ID,
          "dev.usine.worker": ADDRESS.name,
          "dev.usine.process": owner,
          "dev.usine.attempt": attempt,
          "dev.usine.temporary-directory": directoryLabel,
        },
      }),
    );
  return {
    fs,
    directory,
    store,
    shell,
    process,
    modeOf,
    replaceTool,
    otherStore,
    useDaemon,
    addContainer,
    local: yield* process,
  };
});
const StoredContainer = Schema.fromJsonString(Schema.Struct({ args: Schema.Array(Schema.String) }));
type Stand = Effect.Success<typeof stand>;
const platform = Layer.merge(NodeServices.layer, NodeCrypto.layer);

const machineOf = (shell: Stand["shell"], workerDirectory: string): SshMachine => ({
  address: ADDRESS,
  shell,
  workerDirectory,
  gateway: Option.none(),
  provisioned: Option.none(),
});

describe("the scripts of an attempt container's /tmp", () => {
  it.live(
    "keep the files of an earlier container that can't be removed, and refuse the start",
    () =>
      Effect.gen(function* () {
        const { fs, store, local } = yield* stand;
        const id = "run/execute-stuck";
        yield* fs.writeFileString(`${store}/${local.nameOf(id)}`, '{"labels":{}}');
        yield* fs.makeDirectory(local.pathOf(id), { recursive: true });
        yield* fs.writeFileString(`${local.pathOf(id)}/in-use`, "data");
        const error = yield* Effect.scoped(local.start(id)).pipe(Effect.flip);
        assert.include(String(error.cause), "cannot remove");
        const kept = yield* fs.readFileString(`${local.pathOf(id)}/in-use`);
        assert.strictEqual(kept, "data");
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("replace an earlier container and its files, and log only a replacement", () => {
    const logs = capturedLogs();
    const replacements = () =>
      logs.lines.filter((line) => line.includes("Removed the earlier container"));
    return Effect.gen(function* () {
      const { fs, store, local } = yield* stand;
      const id = "run/execute/1";
      const stale = `${local.pathOf(id)}/cache/module`;
      yield* fs.writeFileString(`${store}/${local.nameOf(id)}`, '{"labels":{}}');
      yield* fs.makeDirectory(stale, { recursive: true });
      yield* fs.writeFileString(`${stale}/file`, "");
      yield* fs.chmod(stale, 0o555);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* local.start(id);
          const files = yield* fs.readDirectory(`${local.pathOf(id)}/files`);
          assert.deepStrictEqual(files, []);
          const found = yield* fs.exists(stale);
          assert.isFalse(found);
          assert.lengthOf(replacements(), 1);
          assert.include(replacements()[0], ADDRESS.name);
          assert.include(replacements()[0], local.nameOf(id));
          const labels = yield* fs.readFileString(`${store}/${local.nameOf(id)}`);
          assert.include(labels, local.pathOf(id), "a new container took the name");
        }),
      );
      const afterEnd = yield* fs.exists(local.pathOf(id));
      assert.isFalse(afterEnd);
      yield* Effect.scoped(local.start("run/execute/2"));
      assert.lengthOf(replacements(), 1, "a start without an earlier container logs none");
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(platform, logs.layer)));
  });

  it.live("let only the SSH user reach the directory, also in parents of another mode", () =>
    Effect.gen(function* () {
      const { fs, modeOf, local } = yield* stand;
      const id = "run/execute/1";
      const instance = `${local.workerDirectory}/container-tmp/${INSTANCE_ID}`;
      const modes = Effect.scoped(
        Effect.gen(function* () {
          yield* local.start(id);
          return [
            yield* modeOf(instance),
            yield* modeOf(local.pathOf(id)),
            yield* modeOf(`${local.pathOf(id)}/files`),
          ];
        }),
      );
      const fresh = yield* modes;
      assert.deepStrictEqual(fresh, ["700", "700", "1777"]);
      const parent = yield* modeOf(`${local.workerDirectory}/container-tmp`);
      assert.strictEqual(parent, "700");
      yield* fs.chmod(instance, 0o755);
      const existing = yield* modes;
      assert.deepStrictEqual(existing, ["700", "700", "1777"]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("name a directory of its own for each Attempt ID", () =>
    Effect.gen(function* () {
      const { fs, store, local } = yield* stand;
      const long = "在所有支持的平台上运行完整集成测试并验证数据库迁移和回滚流程及兼容性报告";
      const ids = ["run/a:b/1", "run/a_b/1", "run_a_b_1", `run/${long}/1`];
      const mounts = yield* Effect.forEach(ids, (id) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* local.start(id);
            const container = yield* fs.readFileString(`${store}/${local.nameOf(id)}`);
            const { args } = yield* Schema.decodeEffect(StoredContainer)(container);
            const mounted = args.filter((argument) => argument.includes('"destination=/tmp"'));
            assert.lengthOf(mounted, 1);
            assert.include(mounted[0], `${local.pathOf(id)}/files`);
            return mounted[0];
          }),
        ),
      );
      assert.strictEqual(new Set(mounts).size, ids.length);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("sweep only the instance's containers, and no path that a label doesn't own", () =>
    Effect.gen(function* () {
      const { fs, store, process, addContainer, local } = yield* stand;
      const sibling = local.pathOf("sibling/execute/1");
      const checkout = `${local.workerDirectory}/attempts/other`;
      const crashed = "crashed/execute/1";
      const live = "live/execute/1";
      const neighbor = "neighbor/execute/1";
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* local.start(live, "current");
          yield* local.start(neighbor, "earlier", OTHER_INSTANCE_ID);
          const kept = [
            checkout,
            local.pathOf(live),
            local.pathOf(neighbor, OTHER_INSTANCE_ID),
            sibling,
          ];
          yield* fs.makeDirectory(sibling);
          yield* fs.makeDirectory(checkout, { recursive: true });
          yield* fs.makeDirectory(local.pathOf(crashed));
          yield* addContainer("crashed", crashed, local.pathOf(crashed));
          for (const [index, directory] of kept.entries())
            yield* addContainer(`mislabeled-${index}`, "mislabeled/execute/1", directory);
          // Names the live Attempt itself, so only its container's label shows the use.
          yield* addContainer("duplicate", live, local.pathOf(live));

          // Another process than the one that started the containers, which holds nothing.
          const other = yield* process;
          const removed = yield* other.sweep("current");
          assert.sameMembers(removed, [
            "crashed",
            "mislabeled-0",
            "mislabeled-1",
            "mislabeled-2",
            "mislabeled-3",
            "duplicate",
          ]);
          for (const directory of kept) {
            const present = yield* fs.exists(directory);
            assert.isTrue(present, `${directory} stays`);
          }
          const left = yield* fs.exists(local.pathOf(crashed));
          assert.isFalse(left, "the crashed Attempt's directory goes");
          const containers = yield* fs.readDirectory(store);
          assert.sameMembers(containers, [local.nameOf(live), local.nameOf(neighbor)]);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("keep both directories of a running container whose label names another one", () =>
    Effect.gen(function* () {
      const { fs, addContainer, local } = yield* stand;
      const directories = [local.pathOf("own/execute/1"), local.pathOf("recorded/execute/1")];
      const [own = "", recorded = ""] = directories;
      for (const path of directories) yield* fs.makeDirectory(path, { recursive: true });
      yield* addContainer("running", "own/execute/1", recorded, "current");
      yield* local.sweep("current");
      const kept = yield* fs.readDirectory(`${own}/..`);
      assert.sameMembers(
        kept.map((name) => `${own.slice(0, own.lastIndexOf("/"))}/${name}`),
        directories,
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("keep a running preflight's files until a sweep removes its container", () =>
    Effect.gen(function* () {
      const { fs, store, process, local } = yield* stand;
      const names = ["usine-preflight-eu-1", "usine-preflight-eu-2-stuck"] as const;
      const [removable, stuck] = names;
      const files = (name: string) => `${local.pathOf(name)}/files/in-use`;
      const present = Effect.filter(names, (name) => fs.exists(files(name)));
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* local.startPreflight(removable, "earlier");
          yield* fs.writeFileString(files(removable), "data");
          // Holds nothing, as a process that started after the preflight's.
          const fresh = yield* process;
          const ofOwner = yield* fresh.sweep("earlier");
          assert.deepStrictEqual(ofOwner, []);
          const running = yield* present;
          assert.deepStrictEqual(running, [removable], "its own process keeps it");
          const removed = yield* fresh.sweep("current");
          assert.deepStrictEqual(removed, [removable]);
          const swept = yield* fs.exists(local.pathOf(removable));
          assert.isFalse(swept, "the files go with the container");
          yield* local.startPreflight(stuck, "earlier");
          yield* fs.writeFileString(files(stuck), "data");
        }),
      );
      const fresh = yield* process;
      const error = yield* fresh.sweep("current").pipe(Effect.flip);
      assert.strictEqual(error._tag, "ExecutorOperationError");
      const kept = yield* present;
      assert.deepStrictEqual(kept, [stuck], "a container that can't be removed keeps its files");
      const containers = yield* fs.readDirectory(store);
      assert.deepStrictEqual(containers, [stuck]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live.each([
    { change: "container runtime", runtime: "podman", instance: INSTANCE, daemon: "store" },
    { change: "GitHub App", runtime: "docker", instance: `${INSTANCE}-2`, daemon: "store" },
    { change: "Docker context", runtime: "docker", instance: INSTANCE, daemon: "otherStore" },
  ] as const)("keep the files of running containers after a change of $change", (changed) => {
    const logs = capturedLogs();
    return Effect.gen(function* () {
      const machine = yield* stand;
      const { fs, directory, shell, local } = machine;
      const attempt = "run/execute/1";
      const preflight = "usine-preflight-eu-1";
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* local.start(attempt);
          yield* local.startPreflight(preflight, "earlier");
          const files = [attempt, preflight].map((id) => `${local.pathOf(id)}/files/in-use`);
          for (const file of files) yield* fs.writeFileString(file, "data");
          yield* machine.useDaemon(machine[changed.daemon]);
          const later = yield* localContainers(
            shell,
            directory,
            changed.runtime,
            IMAGE,
            changed.instance,
          );
          const leftover = later.pathOf("leftover/execute/1");
          yield* fs.makeDirectory(leftover);
          const removed = yield* later.sweep("current");
          assert.deepStrictEqual(removed, []);
          const present = yield* Effect.filter([...files, leftover], (path) => fs.exists(path));
          assert.deepStrictEqual(present, files, "only the leftover of its own scope goes");
          const warned = logs.lines.filter((line) => line.includes("another container runtime"));
          assert.lengthOf(warned, 1);
          for (const id of [attempt, preflight]) assert.include(warned[0], local.pathOf(id));
          yield* machine.useDaemon(machine.store);
          const cleaned = yield* (yield* machine.process).sweep("current");
          assert.sameMembers(cleaned, [local.nameOf(attempt), preflight]);
          const left = yield* Effect.filter(files, (path) => fs.exists(path));
          assert.deepStrictEqual(left, [], "a sweep of the earlier scope removes them");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(platform, logs.layer)));
  });

  it.live.each([
    { change: "runtime", runtime: "podman", daemon: "store" },
    { change: "Docker daemon", runtime: "docker", daemon: "otherStore" },
  ] as const)(
    "start an Attempt again on another $change without the files of its running container",
    ({ runtime, daemon }) =>
      Effect.gen(function* () {
        const machine = yield* stand;
        const { fs, directory, shell, local } = machine;
        const id = "run/execute/1";
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* local.start(id);
            const file = `${local.pathOf(id)}/files/in-use`;
            yield* fs.writeFileString(file, "data");
            yield* machine.useDaemon(machine[daemon]);
            const later = yield* localContainers(shell, directory, runtime, IMAGE);
            yield* Effect.scoped(later.start(id, "current"));
            const kept = yield* fs.exists(file);
            assert.isTrue(kept);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  // Docker's `rm --force` succeeds for a container that the daemon doesn't have.
  it.live("keep a running container's files if the Docker context changes after the check", () =>
    Effect.gen(function* () {
      const { fs, store, otherStore, process, replaceTool, useDaemon, local } = yield* stand;
      yield* replaceTool("docker", 'container-cli "$@" || [ "$1" = rm ]');
      const id = "run/execute/1";
      const file = `${local.pathOf(id)}/files/in-use`;
      const expectKept = Effect.fnUntraced(function* (after: string) {
        const present = yield* fs.exists(file);
        assert.isTrue(present, `the files stay after ${after}`);
        const containers = yield* fs.readDirectory(store);
        assert.deepStrictEqual(containers, [local.nameOf(id)]);
      });
      const later = yield* process;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* local.start(id);
          yield* fs.writeFileString(file, "data");
          yield* useDaemon(otherStore);
          const sweep = yield* later.sweep("current").pipe(Effect.flip);
          assert.include(sweep.message, "another container store");
          yield* expectKept("a sweep");
          const start = yield* Effect.scoped(later.start(id)).pipe(Effect.flip);
          assert.include(start.message, "another container store");
          yield* expectKept("a start");
        }),
      );
      yield* expectKept("the end of the Attempt");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("refuse a container that started in another store than its directory's", () =>
    Effect.gen(function* () {
      const { fs, directory, otherStore, replaceTool, local } = yield* stand;
      const id = "run/execute/1";
      // The context changes while the directory is created, after the check before it.
      yield* replaceTool(
        "chmod",
        `/bin/ln -sfn ${otherStore} ${directory}/docker-context; exec /bin/chmod "$@"`,
      );
      const error = yield* Effect.scoped(local.start(id)).pipe(Effect.flip);
      assert.include(error.message, "another container store");
      const containers = yield* fs.readDirectory(otherStore);
      assert.deepStrictEqual(containers, [], "the container is removed");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live.each([
    {
      problem: "the container CLI is gone",
      breaks: ({ fs, directory }: Stand) => fs.remove(`${directory}/bin/docker`),
    },
    {
      problem: "a container's row is incomplete",
      breaks: ({ fs, store }: Stand) => fs.rename(`${store}/running`, `${store}/running-malformed`),
    },
    {
      problem: "a listed path isn't directly in the instance's directory",
      breaks: ({ replaceTool }: Stand) => replaceTool("find", `printf '%s/nested/child\\0' "$1"`),
    },
  ])("remove nothing if $problem", ({ breaks }) =>
    Effect.gen(function* () {
      const machine = yield* stand;
      const { fs, addContainer, local } = machine;
      const running = local.pathOf("running/execute/1");
      const leftover = local.pathOf("leftover/execute/1");
      const nested = `${running}/../nested/child`;
      for (const path of [running, leftover, nested])
        yield* fs.makeDirectory(path, { recursive: true });
      yield* addContainer("running", "running/execute/1", running, "current");
      yield* breaks(machine);
      const error = yield* local.sweep("current").pipe(Effect.flip);
      assert.strictEqual(error._tag, "ExecutorOperationError");
      for (const path of [running, leftover, nested]) {
        const present = yield* fs.exists(path);
        assert.isTrue(present, `${path} stays`);
      }
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("identify Podman's store if it doesn't name its database, but no empty identity", () =>
    Effect.gen(function* () {
      const { shell, replaceTool, local } = yield* stand;
      const read = readStore(local.commands, "preflight", shell, "podman");
      yield* replaceTool(
        "podman",
        `case "$3" in *Database*) exit 125 ;; *) echo '/home/usine/my storage overlay' ;; esac`,
      );
      const store = yield* read;
      assert.strictEqual(store, "/home/usine/my storage overlay");
      // As a CLI that can't reach its daemon can print.
      yield* replaceTool("podman", "echo '  '");
      const error = yield* read.pipe(Effect.flip);
      assert.include(error.message, "didn't identify its container store");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("refuse a storage whose programs can't run", () =>
    Effect.gen(function* () {
      const { shell, replaceTool, local } = yield* stand;
      // Without the execute permission, the kernel refuses the program as it does with noexec.
      yield* replaceTool("chmod", "exit 0");
      const error = yield* verifyTemporaryStorage(
        local.commands,
        machineOf(shell, local.workerDirectory),
        "preflight",
      ).pipe(Effect.flip);
      assert.include(error.message, "without noexec");
      assert.include(String(error.cause), "ermission denied");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("accept a storage that runs programs and leave no probe in it", () =>
    Effect.gen(function* () {
      const { fs, shell, local } = yield* stand;
      const machine = machineOf(shell, local.workerDirectory);
      yield* verifyTemporaryStorage(local.commands, machine, "preflight");
      const files = yield* fs.readDirectory(`${local.workerDirectory}/container-tmp`);
      assert.deepStrictEqual(files, []);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
