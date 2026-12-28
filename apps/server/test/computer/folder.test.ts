// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ComputerId } from "@usine/core/computer";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { directoryName, makeSourceDownloads } from "@usine/executor/supervisor";
import { ByteSize, Deferred, Effect, Fiber, FileSystem, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type DataFolderOptions, holdDataFolder } from "../../src/computer/folder.ts";
import { ServerOrigin } from "../../src/deployment.ts";

const repository = RepositoryName.make("acme/demo");
const first = CommitSha.make("1".repeat(40));
const second = CommitSha.make("2".repeat(40));
const origin = ServerOrigin.make("https://usine.example.com");
const laptop = ComputerId.make("laptop");
const platform = Effect.provide([NodeServices.layer, NodeCrypto.layer]);

/** A member's home folder, and links that start there with the default data folder. */
const member = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "usine-folder-" });
  const link = (options: Partial<DataFolderOptions> = {}) =>
    holdDataFolder({ home, origin, id: Option.none(), data: Option.none(), ...options });
  return { home, link, shared: `${home}/.usine/computer/${directoryName(origin)}` };
});

/** The sources of a link in the data folder `root`. `ready` runs before each download. */
const sourcesIn = Effect.fn(function* (root: string, ready: Effect.Effect<void> = Effect.void) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const trees = yield* fs.makeTempDirectoryScoped({ prefix: "usine-trees-" });
  return yield* makeSourceDownloads(
    `${root}/sources`,
    (_, revision) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* ready;
          const tree = `${trees}/${revision}`;
          yield* fs.makeDirectory(tree);
          yield* fs.writeFileString(`${tree}/README.md`, revision);
          const tar = yield* spawner.spawn(
            ChildProcess.make("tar", ["-czf", "-", "-C", tree, "."]),
          );
          return tar.stdout;
        }),
      ),
    { archive: ByteSize.mebibytes(1), tree: ByteSize.mebibytes(1), concurrency: 2 },
  );
});

// One computer has two IDs in the desktop app and a terminal, and one ID for two members in the app.
describe.each([
  { ids: "two IDs", other: ComputerId.make("terminal") },
  { ids: "one ID", other: laptop },
])("two links to one instance with $ids", ({ other }) => {
  it.live("don't delete the source that the other one downloads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link } = yield* member;
      const half = yield* Deferred.make<void>();
      const go = yield* Deferred.make<void>();
      const ada = yield* link({ id: Option.some(laptop) });
      const grace = yield* link({ id: Option.some(other) });
      const slow = yield* sourcesIn(
        ada.root,
        Deferred.succeed(half, undefined).pipe(Effect.andThen(Deferred.await(go))),
      );
      const fast = yield* sourcesIn(grace.root);
      const downloading = yield* slow.hold(repository, first).pipe(Effect.forkScoped);
      yield* Deferred.await(half);
      yield* fast.hold(repository, second);
      yield* Deferred.succeed(go, undefined);
      const { directory } = yield* Fiber.join(downloading);
      const readme = yield* fs.readFileString(`${directory}/README.md`);
      assert.strictEqual(readme, first);
    }).pipe(Effect.scoped, platform),
  );

  it.live("don't delete the source that a turn of the other one holds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link } = yield* member;
      const ada = yield* link({ id: Option.some(laptop) });
      const grace = yield* link({ id: Option.some(other) });
      const held = yield* Effect.flatMap(sourcesIn(ada.root), ({ hold }) =>
        hold(repository, first),
      );
      yield* Effect.flatMap(sourcesIn(grace.root), ({ hold }) => hold(repository, second));
      const readme = yield* fs.readFileString(`${held.directory}/README.md`);
      assert.strictEqual(readme, first);
    }).pipe(Effect.scoped, platform),
  );
});

describe("the default data folder", () => {
  it.live("is the same one after a restart, with the same ID", () =>
    Effect.gen(function* () {
      const { link } = yield* member;
      const before = yield* Effect.scoped(link());
      const after = yield* Effect.scoped(link());
      assert.deepStrictEqual(after, before);
    }).pipe(Effect.scoped, platform),
  );

  it.live("is another one for each instance address", () =>
    Effect.gen(function* () {
      const { link } = yield* member;
      const origins = ["http://localhost:7443", "https://localhost:7443", "https://localhost_7443"];
      const roots = yield* Effect.forEach(origins, (address) =>
        Effect.scoped(link({ origin: ServerOrigin.make(address), id: Option.some(laptop) })).pipe(
          Effect.map(({ root }) => root),
        ),
      );
      assert.strictEqual(new Set(roots).size, origins.length);
    }).pipe(Effect.scoped, platform),
  );

  // Catches sources that stay behind twice, and a terminal's computer that the instance sees as new
  // because the desktop app was the first to remove the earlier folder.
  it.live("replaces the one of earlier versions, and keeps the ID that was in it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, shared } = yield* member;
      yield* fs.makeDirectory(`${shared}/sources/tree`, { recursive: true });
      yield* fs.writeFileString(`${shared}/id`, "terminal\n");
      yield* link({ id: Option.some(laptop) });
      const there = yield* fs.exists(shared);
      assert.isFalse(there);
      const terminal = yield* link();
      assert.strictEqual(terminal.id, "terminal");
    }).pipe(Effect.scoped, platform),
  );

  it.live("leaves the one of earlier versions to a link that got it from --data and runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, shared } = yield* member;
      const named = yield* link({ id: Option.some(laptop), data: Option.some(shared) });
      yield* fs.writeFileString(`${named.root}/kept`, "");
      yield* link({ id: Option.some(laptop) });
      const there = yield* fs.exists(`${shared}/kept`);
      assert.isTrue(there);
    }).pipe(Effect.scoped, platform),
  );
});
