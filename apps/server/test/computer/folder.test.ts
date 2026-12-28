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
const terminal = ComputerId.make("terminal");
const platform = Effect.provide([NodeServices.layer, NodeCrypto.layer]);
/** Below the 5 seconds of a test, so that a wait that never ends fails with its own error. */
const bounded = Effect.timeout("4 seconds");

/** A member's home folder, and links that start there with the default data folder. */
const member = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "usine-folder-" });
  const link = (options: Partial<DataFolderOptions> = {}) =>
    holdDataFolder({ home, origin, id: Option.none(), data: Option.none(), ...options });
  const folders = `${home}/.usine/computer`;
  return { home, link, folders, shared: `${folders}/${directoryName(origin)}` };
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
  { ids: "two IDs", other: terminal },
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
      yield* Deferred.await(half).pipe(Effect.raceFirst(Fiber.join(downloading)));
      yield* fast.hold(repository, second);
      yield* Deferred.succeed(go, undefined);
      const { directory } = yield* Fiber.join(downloading);
      const readme = yield* fs.readFileString(`${directory}/README.md`);
      assert.strictEqual(readme, first);
    }).pipe(bounded, Effect.scoped, platform),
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
    }).pipe(bounded, Effect.scoped, platform),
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

  // The links run one after another, so a number can't stand in for the ID in the name.
  it.live("is another one for each ID, beside a numbered one for a second link with that ID", () =>
    Effect.gen(function* () {
      const { folders, link } = yield* member;
      const rootOf = (id: ComputerId) =>
        Effect.map(Effect.scoped(link({ id: Option.some(id) })), ({ root }) => root);
      const ofLaptop = yield* rootOf(laptop);
      const ofTerminal = yield* rootOf(terminal);
      assert.notStrictEqual(ofTerminal, ofLaptop);
      const ada = yield* link({ id: Option.some(laptop) });
      const grace = yield* link({ id: Option.some(laptop) });
      assert.strictEqual(ada.root, ofLaptop);
      assert.strictEqual(grace.root, `${ofLaptop}-2`);
      for (const root of [ofLaptop, ofTerminal])
        assert.match(root.replace(folders, ""), /^\/[0-9a-f]{64}$/u);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a lock that fails for another reason and passes for one that a running link holds.
  it.live("isn't replaced by a numbered one when its lock can't be opened", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link } = yield* member;
      const { root } = yield* Effect.scoped(link());
      yield* fs.remove(`${root}/link.lock`);
      yield* fs.makeDirectory(`${root}/link.lock`);
      const error = yield* Effect.flip(link());
      assert.include(error.message, "Can't use the data folder");
      const numbered = yield* fs.exists(`${root}-2`);
      assert.isFalse(numbered);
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
      const kept = yield* link();
      assert.strictEqual(kept.id, terminal);
    }).pipe(Effect.scoped, platform),
  );

  it.live("keeps this computer's ID when an earlier version ran again with another one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, shared } = yield* member;
      yield* fs.makeDirectory(shared, { recursive: true });
      yield* fs.writeFileString(`${shared}.id`, "laptop\n");
      yield* fs.writeFileString(`${shared}/id`, "terminal\n");
      const { id } = yield* link();
      assert.strictEqual(id, laptop);
      const there = yield* fs.exists(shared);
      assert.isFalse(there);
    }).pipe(Effect.scoped, platform),
  );

  it.live("replaces the one of earlier versions, but not a member's own files there", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, shared } = yield* member;
      yield* fs.makeDirectory(`${shared}/sources/tree`, { recursive: true });
      yield* fs.writeFileString(`${shared}/keep.txt`, "");
      yield* link();
      const left = yield* fs.readDirectory(shared);
      assert.deepStrictEqual(left, ["keep.txt"]);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a named link that comes back as a new computer, or without its files.
  it.live("leaves the one of earlier versions to a link that got it from --data, also later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, shared } = yield* member;
      yield* fs.makeDirectory(`${shared}/sources/tree`, { recursive: true });
      yield* fs.writeFileString(`${shared}/id`, "terminal\n");
      const named = link({ data: Option.some(shared) });
      yield* Effect.gen(function* () {
        const { id } = yield* named;
        assert.strictEqual(id, terminal);
        yield* Effect.scoped(link({ id: Option.some(laptop) }));
      }).pipe(Effect.scoped);
      const { id: own } = yield* Effect.scoped(link());
      assert.notStrictEqual(own, terminal, "the ID is the named link's");
      const { id } = yield* named;
      assert.strictEqual(id, terminal);
      const there = yield* fs.exists(`${shared}/sources/tree`);
      assert.isTrue(there);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a removal that goes on in a folder that a link got from --data meanwhile.
  it.live("removes the one of earlier versions before a link can get it from --data", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, link, shared } = yield* member;
      yield* fs.makeDirectory(`${shared}/sources/tree`, { recursive: true });
      const removing = yield* Deferred.make<void>();
      const go = yield* Deferred.make<void>();
      const paused = FileSystem.FileSystem.of({
        ...fs,
        remove: (path, options) =>
          Deferred.succeed(removing, undefined).pipe(
            Effect.andThen(Deferred.await(go)),
            Effect.andThen(fs.remove(path, options)),
          ),
      });
      const upgrade = yield* link({ id: Option.some(laptop) }).pipe(
        Effect.provideService(FileSystem.FileSystem, paused),
        Effect.forkScoped,
      );
      yield* Deferred.await(removing).pipe(Effect.raceFirst(Fiber.join(upgrade)));
      // The path has a symbolic link, since a member can name the same folder in another way.
      yield* fs.symlink(`${home}/.usine`, `${home}/alias`);
      const alias = shared.replace("/.usine/", "/alias/");
      const named = yield* link({ data: Option.some(alias) }).pipe(
        Effect.tap(({ root }) => fs.writeFileString(`${root}/sources`, "held")),
        Effect.forkScoped,
      );
      yield* Fiber.join(named).pipe(Effect.timeoutOption("300 millis"));
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(upgrade);
      yield* Fiber.join(named);
      const held = yield* fs.readFileString(`${shared}/sources`);
      assert.strictEqual(held, "held");
      const third = yield* Effect.flip(link({ data: Option.some(shared) }));
      assert.include(third.message, "Another running usine computer already uses");
    }).pipe(bounded, Effect.scoped, platform),
  );
});
