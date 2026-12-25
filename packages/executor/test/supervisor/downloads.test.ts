// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import {
  ByteSize,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Schedule,
  Scope,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type DownloadLimits, makeSourceDownloads } from "../../src/supervisor/downloads.ts";

const repository = RepositoryName.make("acme/demo");
const first = CommitSha.make("1".repeat(40));
const second = CommitSha.make("2".repeat(40));
const third = CommitSha.make("3".repeat(40));

/** Waits until the tree at `directory` is gone. */
const removed = Effect.fn(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .exists(directory)
    .pipe(
      Effect.repeat({ until: (there) => !there, schedule: Schedule.spaced("10 millis") }),
      Effect.timeout("25 seconds"),
    );
});

describe("the sources of a member's computer", () => {
  const limits: DownloadLimits = {
    archive: ByteSize.mebibytes(1),
    tree: ByteSize.mebibytes(1),
    concurrency: 2,
  };
  /** Downloads whose archive of each revision holds a README that names it. */
  const downloads = Effect.fn(function* (
    corrupt: boolean,
    changed: Partial<DownloadLimits> = {},
    content: (revision: string) => string = (revision) => revision,
    ready: (revision: string) => Effect.Effect<void> = () => Effect.void,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-downloads-" });
    const read: Array<string> = [];
    const service = yield* makeSourceDownloads(
      `${root}/sources`,
      (_, revision) =>
        Stream.unwrap(
          Effect.gen(function* () {
            read.push(revision);
            yield* ready(revision);
            if (corrupt) return Stream.make(new TextEncoder().encode("not an archive"));
            const tree = `${root}/${revision}`;
            yield* fs.makeDirectory(tree);
            yield* fs.writeFileString(`${tree}/README.md`, content(revision));
            const archive = yield* spawner.spawn(
              ChildProcess.make("tar", ["-czf", "-", "-C", tree, "."]),
            );
            // The tar of macOS fills the last block of an archive with zeros.
            return Stream.concat(archive.stdout, Stream.make(new Uint8Array(10_240)));
          }),
        ),
      { ...limits, ...changed },
    );
    return { read, root, service };
  });

  it.live("downloads a revision once, and drops an older one that no turn holds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { read, service } = yield* downloads(false);
      const older = yield* Scope.make();
      const old = yield* service.hold(repository, first).pipe(Scope.provide(older));
      const readme = yield* fs.readFileString(`${old.directory}/README.md`);
      assert.strictEqual(readme, first);
      yield* Effect.scoped(service.hold(repository, first));
      assert.deepStrictEqual(read, [first]);

      const current = yield* service.hold(repository, second);
      const held = yield* fs.readFileString(`${old.directory}/README.md`);
      assert.strictEqual(held, first, "a turn still reads the older revision");
      yield* Scope.close(older, Exit.void);
      yield* removed(old.directory);
      const currentReadme = yield* fs.readFileString(`${current.directory}/README.md`);
      assert.strictEqual(currentReadme, second);
      assert.deepStrictEqual(read, [first, second]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the current revision after its last turn ends", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { read, service } = yield* downloads(false);
      const older = yield* Scope.make();
      const old = yield* service.hold(repository, first).pipe(Scope.provide(older));
      const current = yield* Effect.scoped(service.hold(repository, second));
      yield* Scope.close(older, Exit.void);
      yield* removed(old.directory);
      const readme = yield* fs.readFileString(`${current.directory}/README.md`);
      assert.strictEqual(readme, second);
      yield* Effect.scoped(service.hold(repository, second));
      assert.deepStrictEqual(read, [first, second]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends a turn on an older revision while another turn downloads a newer one", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { service } = yield* downloads(false, {}, undefined, (revision) =>
        revision === third
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      const older = yield* Scope.make();
      const old = yield* service.hold(repository, first).pipe(Scope.provide(older));
      yield* service.hold(repository, second);
      const downloading = yield* service.hold(repository, third).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      const closing = yield* Scope.close(older, Exit.void).pipe(Effect.forkScoped);
      const ended = yield* Fiber.join(closing).pipe(Effect.timeoutOption("20 seconds"));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(downloading);
      assert.isTrue(Option.isSome(ended), "the end of a turn doesn't wait for the download");
      yield* removed(old.directory);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps nothing of a download that doesn't unpack", () =>
    Effect.gen(function* () {
      const { read, service } = yield* downloads(true);
      const failed = yield* Effect.flip(service.hold(repository, first));
      assert.match(failed.message, /Can't unpack the source of acme\/demo/u);
      yield* Effect.flip(service.hold(repository, first));
      assert.lengthOf(read, 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("downloads only so many repositories at once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-downloads-" });
      const release = yield* Deferred.make<void>();
      const reading: Array<string> = [];
      const service = yield* makeSourceDownloads(
        `${root}/sources`,
        (name) =>
          Stream.unwrap(
            Effect.gen(function* () {
              reading.push(name);
              yield* Deferred.await(release);
              return Stream.fail({ message: "stopped" });
            }),
          ),
        limits,
      );
      const names = ["acme/one", "acme/two", "acme/three", "acme/four"];
      const holding = yield* Effect.forEach(
        names,
        (name) => Effect.flip(service.hold(RepositoryName.make(name), first)),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* Effect.sleep("100 millis");
      assert.lengthOf(reading, limits.concurrency);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holding);
      assert.sameMembers(reading, names);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("stops a download at the size of its archive, and of its unpacked tree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const large = yield* downloads(false, { archive: ByteSize.bytes(16) });
      const refused = yield* Effect.flip(large.service.hold(repository, first));
      assert.include(
        refused.message,
        "Can't download the source of acme/demo: the archive is larger",
      );
      // Zeros compress to almost nothing, as an archive made to fill a disk does.
      const bomb = yield* downloads(false, {}, () => "0".repeat(4 * 1024 * 1024));
      const stopped = yield* Effect.flip(bomb.service.hold(repository, first));
      assert.include(
        stopped.message,
        "Can't unpack the source of acme/demo: the unpacked source is larger",
      );
      const [trees] = yield* fs.readDirectory(`${bomb.root}/sources`);
      const left = yield* fs.readDirectory(`${bomb.root}/sources/${trees}`);
      assert.isEmpty(left);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
