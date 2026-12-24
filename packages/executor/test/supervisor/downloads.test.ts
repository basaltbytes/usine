// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { Effect, Exit, FileSystem, Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeSourceDownloads } from "../../src/supervisor/downloads.ts";

const repository = RepositoryName.make("acme/demo");
const first = CommitSha.make("1".repeat(40));
const second = CommitSha.make("2".repeat(40));

describe("the sources of a member's computer", () => {
  /** Downloads whose archive of each revision holds a README that names it. */
  const downloads = Effect.fn(function* (corrupt: boolean) {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-downloads-" });
    const read: Array<string> = [];
    const service = yield* makeSourceDownloads(`${root}/sources`, (_, revision) =>
      Stream.unwrap(
        Effect.gen(function* () {
          read.push(revision);
          if (corrupt) return Stream.make(new TextEncoder().encode("not an archive"));
          const tree = `${root}/${revision}`;
          yield* fs.makeDirectory(tree);
          yield* fs.writeFileString(`${tree}/README.md`, revision);
          const archive = yield* spawner.spawn(
            ChildProcess.make("tar", ["-czf", "-", "-C", tree, "."]),
          );
          return archive.stdout;
        }),
      ),
    );
    return { read, service };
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

      yield* Effect.scoped(service.hold(repository, second));
      const held = yield* fs.exists(old.directory);
      assert.isTrue(held, "a turn still reads the older revision");
      yield* Scope.close(older, Exit.void);
      const current = yield* service.hold(repository, second);
      assert.deepStrictEqual(read, [first, second]);
      const kept = yield* fs.exists(old.directory);
      assert.isFalse(kept);
      const currentReadme = yield* fs.readFileString(`${current.directory}/README.md`);
      assert.strictEqual(currentReadme, second);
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
});
