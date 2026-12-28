// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ComputerId } from "@usine/core/computer";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { directoryName, makeSourceDownloads } from "@usine/executor/supervisor";
import {
  ByteSize,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Logger,
  Option,
  PlatformError,
  Scope,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { type DataFolderOptions, holdDataFolder } from "../../src/computer/folder.ts";
import { ServerOrigin } from "../../src/deployment.ts";
import { holdFileLock } from "../../src/file-lock.ts";

const repository = RepositoryName.make("acme/demo");
const first = CommitSha.make("1".repeat(40));
const second = CommitSha.make("2".repeat(40));
const origin = ServerOrigin.make("https://usine.example.com");
const laptop = ComputerId.make("laptop");
const terminal = ComputerId.make("terminal");
const platform = Effect.provide([NodeServices.layer, NodeCrypto.layer]);
/** Below the 5 seconds of a test, so that a wait that never ends fails with its own error. */
const bounded = Effect.timeout("4 seconds");

/** The names that usine gives a conversation or a repository, and the source of a revision. */
const hash = directoryName("acme/demo");
const tree = `sources/${hash}/${first}`;

/** Writes `files` below `root`, with their folders. */
const write = Effect.fn(function* (root: string, files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  for (const file of files) {
    yield* fs.makeDirectory(`${root}/${file}`.replace(/\/[^/]*$/u, ""), { recursive: true });
    yield* fs.writeFileString(`${root}/${file}`, file === "id" ? "terminal\n" : file);
  }
});

/** The files below `root`, without the lock of a link. */
const filesIn = Effect.fn(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const files: Array<string> = [];
  for (const entry of yield* fs.readDirectory(root, { recursive: true })) {
    const { type } = yield* fs.stat(`${root}/${entry}`);
    if (type === "File" && !entry.includes("link.lock")) files.push(entry);
  }
  return files.sort();
});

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
      const third = yield* link({ id: Option.some(laptop) });
      assert.strictEqual(third.root, `${ofLaptop}-3`);
      for (const root of [ofLaptop, ofTerminal])
        assert.match(root.replace(folders, ""), /^\/[0-9a-f]{64}$/u);
    }).pipe(bounded, Effect.scoped, platform),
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
      yield* write(shared, [
        "id",
        `${tree}/README.md`,
        `${tree}.downloading-aB3dE9/source.tar.gz`,
        `conversations/${hash}/workspace/notes.md`,
        "harnesses/codex/sessions/one.jsonl",
      ]);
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
      yield* write(shared, ["id"]);
      yield* fs.writeFileString(`${shared}.id`, "laptop\n");
      const { id } = yield* link();
      assert.strictEqual(id, laptop);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a removal that goes by a prefix or a parent folder, or runs again at a later start.
  it.live("replaces the one of earlier versions, but not a member's own files there", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, shared } = yield* member;
      const own = [
        "binaries-archive/notes.txt",
        "binaries-backup.zip",
        "binaries-backup/claude",
        "conversations/mine/notes.txt",
        "harnesses/mine/notes.txt",
        "keep.txt",
        `sources/${hash}/${first}-mine/notes.txt`,
        "sources/mine/notes.txt",
      ];
      yield* write(shared, ["id", `${tree}/README.md`, `conversations/${hash}/a.md`, ...own]);
      yield* Effect.scoped(link());
      const left = yield* filesIn(shared);
      assert.deepStrictEqual(left, own);
      yield* write(shared, [`${tree}/later.txt`]);
      yield* Effect.scoped(link());
      const later = yield* fs.exists(`${shared}/${tree}/later.txt`);
      assert.isTrue(later);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a removal of the whole folder that goes by an earlier look at what is in it.
  it.live("keeps a file that a member adds to the earlier one during the removal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, shared } = yield* member;
      yield* write(shared, [`${tree}/README.md`]);
      const meanwhile = FileSystem.FileSystem.of({
        ...fs,
        remove: (path, options) =>
          (path.endsWith(tree) ? write(shared, ["late.txt"]) : Effect.void).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.andThen(fs.remove(path, options)),
          ),
      });
      yield* link().pipe(Effect.provideService(FileSystem.FileSystem, meanwhile));
      const left = yield* filesIn(shared);
      assert.deepStrictEqual(left, ["late.txt"]);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a removal through the link, which another link can use by the path of its target, and an
  // ID that can't move to another file system.
  it.live("keeps the ID and the files of an earlier one that is a symbolic link", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { folders, home, link, shared } = yield* member;
      const offload = `${home}/offload`;
      const files = ["id", `${tree}/README.md`];
      yield* write(offload, files);
      yield* fs.makeDirectory(folders, { recursive: true });
      yield* fs.symlink(offload, shared);
      const otherFileSystem = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          from.startsWith(`${shared}/`)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  description: "EXDEV: cross-device link not permitted",
                }),
              )
            : fs.rename(from, to),
      });
      const { id } = yield* link().pipe(
        Effect.provideService(FileSystem.FileSystem, otherFileSystem),
      );
      assert.strictEqual(id, terminal);
      const left = yield* filesIn(shared);
      assert.deepStrictEqual(left, files);
    }).pipe(Effect.scoped, platform),
  );

  // Catches two links with one ID, of which the instance ends the first.
  it.live("doesn't take the ID of a link that got the target of the earlier one from --data", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { folders, home, link, shared } = yield* member;
      yield* write(`${home}/offload`, ["id"]);
      yield* fs.makeDirectory(folders, { recursive: true });
      yield* fs.symlink(`${home}/offload`, shared);
      const named = yield* link({ data: Option.some(`${home}/offload`) });
      assert.strictEqual(named.id, terminal);
      const { id } = yield* link();
      assert.notStrictEqual(id, terminal);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a named link that comes back as a new computer, or without its files. With --id, the
  // folder has no ID that could mark it.
  it.live.each([
    { ids: "the ID in it", files: ["id", `${tree}/README.md`], given: Option.none<ComputerId>() },
    { ids: "--id", files: [`${tree}/README.md`], given: Option.some(terminal) },
  ])("leaves the earlier one to a link that got it from --data with $ids", ({ files, given }) =>
    Effect.gen(function* () {
      const { link, shared } = yield* member;
      yield* write(shared, files);
      const named = link({ data: Option.some(shared), id: given });
      yield* Effect.gen(function* () {
        const { id } = yield* named;
        assert.strictEqual(id, terminal);
        yield* Effect.scoped(link({ id: Option.some(laptop) }));
      }).pipe(Effect.scoped);
      const { id: own } = yield* Effect.scoped(link());
      assert.notStrictEqual(own, terminal, "the ID is the named link's");
      const { id } = yield* named;
      assert.strictEqual(id, terminal);
      const left = yield* filesIn(shared);
      assert.deepStrictEqual(left, files);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a check for a named link that looks only at the lock of the earlier folder itself.
  it.live("leaves the earlier one while and after a link has a folder in it from --data", () =>
    Effect.gen(function* () {
      const { link, shared } = yield* member;
      yield* write(shared, ["id", `conversations/${hash}/held.txt`]);
      const data = Option.some(`${shared}/conversations/${hash}`);
      const before = yield* Effect.gen(function* () {
        const running = yield* link({ data });
        yield* Effect.scoped(link({ id: Option.some(laptop) }));
        const second = yield* Effect.flip(link({ data }));
        assert.include(second.message, "Another running usine computer already uses");
        return running;
      }).pipe(Effect.scoped);
      const { id } = yield* Effect.scoped(link());
      assert.strictEqual(id, terminal, "the ID in the earlier folder is this computer's");
      const after = yield* link({ data });
      assert.deepStrictEqual(after, before);
      const left = yield* filesIn(shared);
      assert.include(left, `conversations/${hash}/held.txt`);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a link that looks for earlier folders only under its own HOME. The offloaded folder has
  // another name than the one that usine gives it.
  it.live.each([
    { home: "with its usual path", offload: false },
    { home: "with a link to its folders", offload: true },
  ])("leaves it to a link of another home folder that has a folder in it, $home", ({ offload }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { folders, home, link, shared } = yield* member;
      if (offload) {
        yield* fs.makeDirectory(`${home}/offload`);
        yield* fs.makeDirectory(`${home}/.usine`);
        yield* fs.symlink(`${home}/offload`, folders);
      }
      yield* write(shared, ["id", `${tree}/README.md`, `conversations/${hash}/held.txt`]);
      const data = Option.some(`${shared}/conversations/${hash}`);
      const other = yield* member;
      const before = yield* Effect.gen(function* () {
        const running = yield* other.link({ data });
        yield* Effect.scoped(link({ id: Option.some(laptop) }));
        const third = yield* Effect.flip(other.link({ data }));
        assert.include(third.message, "Another running usine computer already uses");
        return running;
      }).pipe(Effect.scoped);
      const after = yield* Effect.scoped(other.link({ data }));
      assert.deepStrictEqual(after, before);
      const left = yield* filesIn(shared);
      assert.include(left, `conversations/${hash}/held.txt`);
      const { id } = yield* link();
      assert.strictEqual(id, terminal, "the ID in the earlier folder is this computer's");
    }).pipe(bounded, Effect.scoped, platform),
  );

  // Catches a removal between the start of a link and its lock. Each path hides from the link in
  // another way that a default start can remove the folder.
  it.live.each([
    { path: "a path under another home folder", offload: false, own: false },
    { path: "the target of a link to its own folders", offload: true, own: true },
    { path: "the target of a link to the folders of another home", offload: true, own: false },
  ])("isn't removed while a link starts in it by $path", ({ offload, own }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { folders, home, link, shared } = yield* member;
      if (offload) {
        yield* fs.makeDirectory(`${home}/offload`);
        yield* fs.makeDirectory(`${home}/.usine`);
        yield* fs.symlink(`${home}/offload`, folders);
      }
      // Only the lock file of an earlier start tells what the last path is.
      if (offload && !own)
        yield* Effect.scoped(link({ origin: ServerOrigin.make("https://other.example.com") }));
      const held = `conversations/${hash}/held.txt`;
      yield* write(shared, [held]);
      const root = `${offload ? shared.replace(folders, `${home}/offload`) : shared}/conversations/${hash}`;
      const starting = yield* Deferred.make<void>();
      const go = yield* Deferred.make<void>();
      const paused = FileSystem.FileSystem.of({
        ...fs,
        makeDirectory: (path, options) =>
          (path === root
            ? Deferred.succeed(starting, undefined).pipe(Effect.andThen(Deferred.await(go)))
            : Effect.void
          ).pipe(Effect.andThen(fs.makeDirectory(path, options))),
      });
      const linkOfNamed = own ? link : (yield* member).link;
      const named = yield* linkOfNamed({ data: Option.some(root) }).pipe(
        Effect.provideService(FileSystem.FileSystem, paused),
        Effect.forkScoped,
      );
      yield* Deferred.await(starting).pipe(Effect.raceFirst(Fiber.join(named)));
      const upgrade = yield* link({ id: Option.some(laptop) }).pipe(Effect.forkScoped);
      yield* Fiber.join(upgrade).pipe(Effect.timeoutOption("300 millis"));
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(named);
      yield* Fiber.join(upgrade);
      const left = yield* filesIn(shared);
      assert.include(left, held);
    }).pipe(bounded, Effect.scoped, platform),
  );

  // Catches a removal that relies on the named link alone to retire the folder.
  it.live("leaves it when a folder in it has the lock of a link", () =>
    Effect.gen(function* () {
      const { link, shared } = yield* member;
      yield* write(shared, [`${tree}/README.md`, `conversations/${hash}/workspace/link.lock`]);
      yield* link();
      const left = yield* filesIn(shared);
      assert.deepStrictEqual(left, [`${tree}/README.md`]);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a computer that comes back as a new one because its ID was away during the update.
  it.live.each([
    { what: "the folder", at: "", away: "missing" },
    { what: "the ID file", at: "/id", away: "missing" },
    { what: "the folder", at: "", away: "an empty mount point" },
  ])("waits for the target of a symbolic link at $what that is $away", ({ at, away }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { folders, home, link, shared } = yield* member;
      const offload = `${home}/offload`;
      yield* write(`${home}/disk`, ["id"]);
      yield* fs.makeDirectory(at === "" ? folders : shared, { recursive: true });
      yield* fs.symlink(`${offload}${at}`, `${shared}${at}`);
      if (away === "missing") {
        const error = yield* Effect.flip(link());
        assert.include(error.message, "or set an ID with --id");
      } else yield* fs.makeDirectory(offload);
      const { id: given } = yield* Effect.scoped(link({ id: Option.some(laptop) }));
      assert.strictEqual(given, laptop);
      yield* fs.remove(offload, { recursive: true, force: true });
      yield* fs.rename(`${home}/disk`, offload);
      const { id } = yield* link();
      assert.strictEqual(id, terminal);
      const target = yield* fs.readLink(`${shared}${at}`);
      assert.strictEqual(target, `${offload}${at}`);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a removal before the start is known to work, and an old ID that stops one with --id.
  it.live.each([
    { problem: "isn't valid", files: [] },
    { problem: "can't be read", files: ["id/notes.txt"] },
  ])("stays while the ID in it $problem, which stops only a start without --id", ({ files }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, shared } = yield* member;
      yield* write(shared, [...files, `${tree}/README.md`]);
      if (files.length === 0) yield* fs.writeFileString(`${shared}/id`, "bad id!\n");
      const before = yield* filesIn(shared);
      yield* Effect.flip(link());
      const { id: given } = yield* Effect.scoped(link({ id: Option.some(laptop) }));
      assert.strictEqual(given, laptop);
      const left = yield* filesIn(shared);
      assert.deepStrictEqual(left, before);
      yield* fs.remove(`${shared}/id`, { recursive: true });
      yield* write(shared, ["id"]);
      const { id } = yield* link();
      assert.strictEqual(id, terminal);
      const there = yield* fs.exists(shared);
      assert.isFalse(there, "the start that could keep the ID removes the folder");
    }).pipe(Effect.scoped, platform),
  );

  it.live("stays when the start can't get its own data folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, shared } = yield* member;
      const { root } = yield* Effect.scoped(link({ id: Option.some(terminal) }));
      yield* fs.remove(`${root}/link.lock`);
      yield* fs.makeDirectory(`${root}/link.lock`);
      yield* fs.remove(`${shared}.retired`);
      const files = ["id", `${tree}/README.md`];
      yield* write(shared, files);
      yield* Effect.flip(link());
      const left = yield* filesIn(shared);
      assert.deepStrictEqual(left, files);
    }).pipe(Effect.scoped, platform),
  );

  // Catches a removal that goes on in a folder that a link got from --data meanwhile.
  it.live("removes the one of earlier versions before a link can get it from --data", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, link, shared } = yield* member;
      yield* write(shared, ["id", `${tree}/README.md`]);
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
        Effect.tap(({ root }) => write(root, [`${tree}/held.txt`])),
        Effect.forkScoped,
      );
      yield* Fiber.join(named).pipe(Effect.timeoutOption("300 millis"));
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(upgrade);
      yield* Fiber.join(named);
      const held = yield* fs.exists(`${shared}/${tree}/held.txt`);
      assert.isTrue(held);
      const third = yield* Effect.flip(link({ data: Option.some(shared) }));
      assert.include(third.message, "Another running usine computer already uses");
    }).pipe(bounded, Effect.scoped, platform),
  );
});

describe("a link that starts while another one selects its data folder", () => {
  /** Holds the start lock of a member until `release`, and signals when a link waits for it. */
  const starting = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { folders, ...rest } = yield* member;
    yield* fs.makeDirectory(folders, { recursive: true });
    const lock = `${folders}/start.lock`;
    const holder = yield* Effect.acquireRelease(Scope.make(), Scope.close);
    yield* holdFileLock(lock).pipe(Scope.provide(holder));
    const waiting = yield* Deferred.make<void>();
    const logger = Logger.make<unknown, void>(({ message }) => {
      if (String(message).includes("Waiting for another link"))
        Deferred.doneUnsafe(waiting, Effect.void);
    });
    return {
      ...rest,
      lock,
      release: Scope.close(holder, Exit.void),
      /** Starts `link` in the background and returns it once it waits. */
      untilWaiting: Effect.fn(function* <A, E, R>(link: Effect.Effect<A, E, R>) {
        const fiber = yield* link.pipe(Effect.provide(Logger.layer([logger])), Effect.forkScoped);
        yield* Deferred.await(waiting).pipe(Effect.raceFirst(Fiber.join(fiber)));
        return fiber;
      }),
    };
  });

  /** Moves the clock until `fiber` ends, for two minutes at most, and returns the seconds. */
  const secondsUntilEnd = Effect.fn(function* <A, E>(fiber: Fiber.Fiber<A, E>) {
    let seconds = 0;
    for (; seconds < 120 && fiber.pollUnsafe() === undefined; seconds += 1) {
      yield* TestClock.adjust("1 second");
      yield* TestClock.withLive(Effect.sleep("1 millis"));
    }
    return seconds;
  });

  it.effect("gives up after a minute", () =>
    Effect.gen(function* () {
      const { link, untilWaiting } = yield* starting;
      const fiber = yield* untilWaiting(Effect.flip(link()));
      const seconds = yield* secondsUntilEnd(fiber);
      assert.approximately(seconds, 60, 5);
      const error = yield* Fiber.join(fiber);
      assert.include(error.message, "another usine computer is still starting");
    }).pipe(Effect.scoped, platform),
  );

  // Catches a minute of waiting, and then the wrong reason, for a lock that can't be opened.
  it.effect("ends at once when the lock can't be opened anymore", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { link, lock, release, untilWaiting } = yield* starting;
      const fiber = yield* untilWaiting(Effect.flip(link()));
      // The next try after this is on the clock, so none comes between the release and the folder.
      yield* TestClock.adjust("1 second");
      yield* release;
      yield* fs.remove(lock);
      yield* fs.makeDirectory(lock);
      const seconds = yield* secondsUntilEnd(fiber);
      assert.isBelow(seconds, 5);
      const error = yield* Fiber.join(fiber);
      assert.notInclude(error.message, "still starting");
    }).pipe(Effect.scoped, platform),
  );

  it.live("waits for a new folder in the earlier one, but not for one elsewhere", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, link, release, shared, untilWaiting } = yield* starting;
      yield* link({ data: Option.some(`${home}/elsewhere/new`) });
      yield* fs.makeDirectory(shared);
      yield* fs.symlink(shared, `${home}/alias`);
      const data = `${home}/alias/new`;
      const fiber = yield* untilWaiting(link({ data: Option.some(data) }));
      const early = yield* fs.exists(`${data}/link.lock`);
      assert.isFalse(early);
      yield* release;
      const { root } = yield* Fiber.join(fiber);
      assert.strictEqual(root, data);
    }).pipe(bounded, Effect.scoped, platform),
  );
});
