// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { ContainerImage } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option } from "effect";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { verifyTemporaryStorage } from "../../../src/ssh/temporary-storage.ts";
import { ADDRESS, INSTANCE_ID } from "../support.ts";
import { INSTANCE, localContainers, localShell, OTHER_INSTANCE_ID } from "./support.ts";

const IMAGE = ContainerImage.make("test-image");

/** Sets up the real scripts on this machine, with a CLI that keeps its containers as files. */
const stand = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-attempt-tmp-" });
  const store = `${directory}/containers`;
  yield* fs.makeDirectory(`${directory}/bin`);
  yield* fs.makeDirectory(store);
  yield* fs.copyFile(
    fileURLToPath(new URL("../../fixtures/container-store.cjs", import.meta.url)),
    `${directory}/bin/docker`,
  );
  yield* fs.chmod(`${directory}/bin/docker`, 0o755);
  const shell = localShell({
    PATH: `${directory}/bin:${env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
    HOME: directory,
    USINE_TEST_CONTAINERS: store,
  });
  const process = localContainers(shell, directory, "docker", IMAGE);
  const modeOf = (path: string) =>
    fs.stat(path).pipe(Effect.map(({ mode }) => (mode & 0o7777).toString(8)));
  return { fs, store, shell, process, modeOf, local: yield* process };
});
const platform = Layer.merge(NodeServices.layer, NodeCrypto.layer);

describe("the scripts of an attempt container's /tmp", () => {
  it.live(
    "keep the files of an earlier container that can't be removed, and refuse the start",
    () =>
      Effect.gen(function* () {
        const { fs, store, local } = yield* stand;
        const id = "run/execute-stuck";
        yield* fs.writeFileString(`${store}/${local.nameOf(id)}`, "{}");
        yield* fs.makeDirectory(local.pathOf(id), { recursive: true });
        yield* fs.writeFileString(`${local.pathOf(id)}/in-use`, "data");
        const error = yield* Effect.scoped(local.start(id)).pipe(Effect.flip);
        assert.include(String(error.cause), "cannot remove");
        const kept = yield* fs.readFileString(`${local.pathOf(id)}/in-use`);
        assert.strictEqual(kept, "data");
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("replace an earlier container and its files", () =>
    Effect.gen(function* () {
      const { fs, store, local } = yield* stand;
      const id = "run/execute/1";
      const stale = `${local.pathOf(id)}/cache/module`;
      yield* fs.writeFileString(`${store}/${local.nameOf(id)}`, "{}");
      yield* fs.makeDirectory(stale, { recursive: true });
      yield* fs.writeFileString(`${stale}/file`, "");
      yield* fs.chmod(stale, 0o555);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* local.start(id);
          const files = yield* fs.readDirectory(local.pathOf(id));
          assert.deepStrictEqual(files, []);
          const labels = yield* fs.readFileString(`${store}/${local.nameOf(id)}`);
          assert.include(labels, local.pathOf(id), "a new container took the name");
        }),
      );
      const afterEnd = yield* fs.exists(local.pathOf(id));
      assert.isFalse(afterEnd);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("let only the SSH user reach the directory, also in parents of another mode", () =>
    Effect.gen(function* () {
      const { fs, modeOf, local } = yield* stand;
      const id = "run/execute/1";
      const instance = `${local.workerDirectory}/container-tmp/${INSTANCE_ID}`;
      const modes = Effect.scoped(
        Effect.gen(function* () {
          yield* local.start(id);
          return [yield* modeOf(instance), yield* modeOf(local.pathOf(id))];
        }),
      );
      const fresh = yield* modes;
      assert.deepStrictEqual(fresh, ["700", "1777"]);
      const parent = yield* modeOf(`${local.workerDirectory}/container-tmp`);
      assert.strictEqual(parent, "700");
      yield* fs.chmod(instance, 0o755);
      const existing = yield* modes;
      assert.deepStrictEqual(existing, ["700", "1777"]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("name a directory of its own for each Attempt ID", () =>
    Effect.gen(function* () {
      const { local } = yield* stand;
      const ids = ["run/a:b/1", "run/a_b/1", "run/a_3a_b/1", "run_a_b_1", ".", ".."];
      assert.strictEqual(new Set(ids.map((id) => local.pathOf(id))).size, ids.length);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("sweep only the instance's containers, and no path that a label doesn't own", () =>
    Effect.gen(function* () {
      const { fs, store, process, local } = yield* stand;
      const checkout = `${local.workerDirectory}/attempts/other`;
      const crashed = "crashed/execute/1";
      const live = "live/execute/1";
      const neighbor = "neighbor/execute/1";
      const container = (name: string, attempt: string, directory: string) =>
        fs.writeFileString(
          `${store}/${name}`,
          jsonKey({
            "dev.usine.instance": INSTANCE,
            "dev.usine.instance-id": INSTANCE_ID,
            "dev.usine.worker": ADDRESS.name,
            "dev.usine.process": "earlier",
            "dev.usine.attempt": attempt,
            "dev.usine.temporary-directory": directory,
          }),
        );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* local.start(live, "current");
          yield* local.start(neighbor, "earlier", OTHER_INSTANCE_ID);
          const kept = [checkout, local.pathOf(live), local.pathOf(neighbor, OTHER_INSTANCE_ID)];
          yield* fs.makeDirectory(checkout, { recursive: true });
          yield* fs.makeDirectory(local.pathOf(crashed));
          yield* container("crashed", crashed, local.pathOf(crashed));
          for (const [index, directory] of kept.entries())
            yield* container(`mislabeled-${index}`, "mislabeled/execute/1", directory);
          // Names the live Attempt itself, so only its container's label shows the use.
          yield* container("duplicate", live, local.pathOf(live));

          // Another process than the one that started the containers, which holds nothing.
          const other = yield* process;
          const removed = yield* other.sweep("current");
          assert.sameMembers(removed, [
            "crashed",
            "mislabeled-0",
            "mislabeled-1",
            "mislabeled-2",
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

  it.live("accept a storage that runs programs and leave no probe in it", () =>
    Effect.gen(function* () {
      const { fs, shell, local } = yield* stand;
      const machine = {
        address: ADDRESS,
        shell,
        workerDirectory: local.workerDirectory,
        gateway: Option.none(),
        provisioned: Option.none(),
      };
      yield* verifyTemporaryStorage(local.commands, machine, "docker", "preflight");
      const files = yield* fs.readDirectory(`${local.workerDirectory}/container-tmp`);
      assert.deepStrictEqual(files, []);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
