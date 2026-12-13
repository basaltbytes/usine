// @module-tag git
// @module-tag timing
import { directoryName } from "../../src/supervisor/names.ts";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { Clock, Duration, Effect, Exit, FileSystem, Option, Redacted, Schema, Scope } from "effect";
import { Base64 } from "effect/encoding";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeSupervisorSources, type SourceOrigin } from "../../src/supervisor/sources.ts";
import { plainArgs } from "./runtime-fixture.ts";

describe("the supervisor's source", () => {
  const git = Effect.fn(function* (cwd: string, ...args: ReadonlyArray<string>) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner.string(
      ChildProcess.make("git", ["-C", cwd, ...args], {
        env: {
          GIT_AUTHOR_NAME: "usine",
          GIT_AUTHOR_EMAIL: "usine@example.com",
          GIT_COMMITTER_NAME: "usine",
          GIT_COMMITTER_EMAIL: "usine@example.com",
        },
        extendEnv: true,
      }),
    );
  });

  /** A repository with one commit, and the origin that fetches it. */
  const originRepository = Effect.fn(function* (tokens: Array<RepositoryName> = []) {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-source-origin-" });
    yield* git(directory, "init", "--quiet", "--initial-branch=main");
    yield* fs.writeFileString(`${directory}/README.md`, "first\n");
    yield* git(directory, "add", "README.md");
    yield* git(directory, "commit", "--quiet", "-m", "first");
    const commit = (contents: string) =>
      fs
        .writeFileString(`${directory}/README.md`, contents)
        .pipe(Effect.andThen(git(directory, "commit", "--quiet", "-am", contents)));
    const origin: SourceOrigin = {
      url: () => `file://${directory}`,
      credential: (name) =>
        Effect.sync(() => {
          tokens.push(name);
          return Option.some({ token: Redacted.make("ghs_unused"), username: "octocat" });
        }),
    };
    return { directory, commit, origin };
  });

  const repository = RepositoryName.make("acme/demo");

  it.live(
    "separates repository identities, checks fetched objects and removes absolute links",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const native = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-source-safety-" });
        const origin = yield* originRepository();
        yield* fs.symlink("/etc/passwd", `${origin.directory}/absolute`);
        yield* fs.symlink("README.md", `${origin.directory}/relative`);
        yield* git(origin.directory, "add", ".");
        yield* git(origin.directory, "commit", "-qm", "links");
        const commands: Array<ReadonlyArray<string>> = [];
        const headers: Array<string> = [];
        const audited = ChildProcessSpawner.make((command) => {
          assert(command._tag === "StandardCommand");
          commands.push(plainArgs(command));
          if (plainArgs(command).includes("fetch"))
            headers.push(String(command.options.env?.["GIT_CONFIG_VALUE_0"]));
          return native.spawn(command);
        });
        const sources = yield* makeSupervisorSources(root, origin.origin).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, audited),
        );
        const trees = yield* sources.prepare([
          RepositoryName.make("a/b_c"),
          RepositoryName.make("a_b/c"),
        ]);
        assert.strictEqual(new Set(trees.map((tree) => tree.directory)).size, 2);
        for (const tree of trees) {
          const absolute = yield* fs.exists(`${tree.directory}/absolute`);
          const relative = yield* fs.readLink(`${tree.directory}/relative`);
          assert.isFalse(absolute);
          assert.strictEqual(relative, "README.md");
        }
        const fetches = commands.filter((args) => args.includes("fetch"));
        assert.lengthOf(fetches, 2);
        // git sends the credential's user name, which is the operator's login for a user's token.
        assert.deepStrictEqual(
          headers,
          fetches.map(() => `Authorization: Basic ${Base64.encode("octocat:ghs_unused")}`),
        );
        for (const args of fetches) {
          assert.includeMembers(
            [...args],
            ["transfer.fsckObjects=true", "gc.autoDetach=false", "maintenance.autoDetach=false"],
          );
        }
        for (const repository of ["a/.", "a/.."]) {
          const failed = yield* sources
            .prepare([RepositoryName.make(repository)])
            .pipe(Effect.flip);
          assert.include(failed.message, "path segment");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("finishes automatic cache maintenance before the next concurrent turn fetches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const origin = yield* originRepository();
      const cache = `${root}/repos/${directoryName(repository)}.git`;
      yield* git(root, "init", "--bare", "--quiet", cache);
      yield* git(cache, "config", "maintenance.strategy", "gc");
      yield* git(cache, "config", "gc.autoPackLimit", "1");
      yield* git(cache, "config", "fetch.unpackLimit", "1");
      yield* git(cache, "config", "maintenance.autoDetach", "true");
      const trace = `${root}/git.trace`;
      const events = `${root}/git.events`;
      const traced = ChildProcessSpawner.make((command) =>
        native.spawn(ChildProcess.setEnv(command, { GIT_TRACE: trace, GIT_TRACE2_EVENT: events })),
      );
      const sources = yield* makeSupervisorSources(root, origin.origin).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, traced),
      );

      for (const round of [1, 2]) {
        yield* origin.commit(`round ${round}\n`);
        yield* Effect.forEach([1, 2], () => sources.prepare([repository]).pipe(Effect.scoped), {
          concurrency: "unbounded",
        });
        const packs = yield* fs.readDirectory(`${cache}/objects/pack`);
        // The cache has no refs, so gc writes one cruft pack from Git 2.41 and loose objects before.
        assert.isAtMost(
          packs.filter((name) => name.endsWith(".pack")).length,
          1,
          "automatic maintenance consolidates the fetched packs before returning",
        );
      }
      const commands = yield* fs.readFileString(trace);
      assert.include(commands, "maintenance run --auto");
      assert.include(commands, "git repack", "automatic maintenance repacked the fetched objects");
      assert.notInclude(commands, "--detach", "maintenance stays inside the fetch process");
      const TraceEvent = Schema.fromJsonString(
        Schema.Struct({
          sid: Schema.String,
          event: Schema.String,
          argv: Schema.String.pipe(Schema.Array, Schema.optionalKey),
        }),
      );
      const lines = (yield* fs.readFileString(events)).trim().split("\n");
      const logged = yield* Effect.forEach(lines, (line) => Schema.decodeEffect(TraceEvent)(line));
      const fetches = logged.filter(
        (event) => event.event === "start" && event.argv?.includes("fetch") === true,
      );
      assert.lengthOf(fetches, 4);
      for (const [index, fetch] of fetches.entries()) {
        // Git gives each child process its parent's session id followed by `/`.
        const tree = logged.filter(
          (event) => event.sid === fetch.sid || event.sid.startsWith(`${fetch.sid}/`),
        );
        const last = tree.at(-1);
        assert(last !== undefined);
        assert.strictEqual(last.sid, fetch.sid, "no child outlives its fetch");
        const next = fetches[index + 1];
        if (next !== undefined) {
          assert.isBelow(
            logged.indexOf(last),
            logged.indexOf(next),
            "fetches of the same cache do not overlap",
          );
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps a tree while a turn holds it, however old, and removes it after", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const origin = yield* originRepository();
      const sources = yield* makeSupervisorSources(root, origin.origin);

      // A turn that started on the first head two days ago still reads it.
      const firstTurn = yield* Scope.make();
      const [first] = yield* sources.prepare([repository]).pipe(Scope.provide(firstTurn));
      assert(first !== undefined);
      const now = yield* Clock.currentTimeMillis;
      const twoDaysAgo = (now - Duration.toMillis(Duration.days(2))) / 1000;
      yield* fs.utimes(first.directory, twoDaysAgo, twoDaysAgo);

      yield* origin.commit("second\n");
      const secondTurn = yield* Scope.make();
      const [second] = yield* sources.prepare([repository]).pipe(Scope.provide(secondTurn));
      assert(second !== undefined);
      assert.notStrictEqual(second.revision, first.revision);
      const secondReadme = yield* fs.readFileString(`${second.directory}/README.md`);
      assert.strictEqual(secondReadme, "second\n");
      const kept = yield* fs.readFileString(`${first.directory}/README.md`);
      assert.strictEqual(kept, "first\n", "the first turn still reads the previous head");

      yield* Scope.close(firstTurn, Exit.void);
      const removed = yield* fs.exists(first.directory);
      assert.isFalse(removed, "a tree that is no longer the head goes once no turn holds it");
      yield* Scope.close(secondTurn, Exit.void);
      const head = yield* fs.exists(second.directory);
      assert.isTrue(head, "the head's tree stays for the next turn");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("prepares one repository for concurrent turns", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const origin = yield* originRepository();
      const sources = yield* makeSupervisorSources(root, origin.origin);
      for (const round of [1, 2, 3, 4, 5]) {
        yield* origin.commit(`round ${round}\n`);
        const head = (yield* git(origin.directory, "rev-parse", "HEAD")).trim();
        const prepared = yield* Effect.forEach([1, 2, 3], () => sources.prepare([repository]), {
          concurrency: "unbounded",
        });
        for (const [source] of prepared) {
          assert(source !== undefined);
          assert.strictEqual(source.revision, head);
          const readme = yield* fs.readFileString(`${source.directory}/README.md`);
          assert.strictEqual(readme, `round ${round}\n`);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fails with the reason when a repository can't be fetched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const sources = yield* makeSupervisorSources(root, {
        url: () => `file://${root}/missing`,
        credential: () => Effect.succeedNone,
      });
      const failure = yield* sources.prepare([RepositoryName.make("acme/gone")]).pipe(Effect.flip);
      assert.match(
        failure.message,
        /^Can't prepare the source of acme\/gone: git exited with code 128: /u,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
