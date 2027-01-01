// @module-tag timing
import { createRequire } from "node:module";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { PluginName } from "@usine/core/plugin";
import { Deferred, Effect, Fiber, FileSystem, Option, Path, PlatformError } from "effect";
import {
  npmReason,
  preparePlugins,
  readPluginsManifest,
  readSnapshot,
  stagePlugins,
} from "../../src/plugins/folder.ts";
import { realPackage } from "../../src/plugins/loader.ts";

describe("npmReason", () => {
  it("says what failed in the npm that builds a Git repository", () => {
    const stderr = `npm warn using --force Recommended protections disabled.
npm error code 1
npm error git dep preparation failed
npm error command /usr/bin/node npm-cli.js install --force
npm error npm warn using --force Recommended protections disabled.
npm error npm error code ETARGET
npm error npm error notarget No matching version found for @acme/x@9.0.0.
npm error A complete log of this run can be found in: /root/.npm/_logs/debug-0.log
`;
    assert.strictEqual(
      npmReason(stderr, 1),
      "git dep preparation failed: No matching version found for @acme/x@9.0.0.",
    );
  });

  it("gives the status when npm says nothing", () => {
    assert.strictEqual(npmReason("npm warn old lockfile\n", 7), "npm exited with status 7");
  });
});

describe("preparePlugins", () => {
  it.live("links the plugins to this server's packages, and removes only old installs", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usine-prepare-" });
      const plugins = path.join(directory, "plugins");
      const install = (name: string) => path.join(plugins, ".installs", name);
      const longAgo = 1_000;
      for (const name of ["current", "replaced", "in-progress"]) {
        yield* fileSystem.makeDirectory(path.join(install(name), "node_modules"), {
          recursive: true,
        });
        if (name !== "in-progress") yield* fileSystem.utimes(install(name), longAgo, longAgo);
      }
      yield* fileSystem.writeFileString(path.join(plugins, "package.json"), "{}");
      yield* fileSystem.symlink(
        path.join(".installs", "current", "node_modules"),
        path.join(plugins, "node_modules"),
      );
      // The server that installed the plugins is gone.
      const effect = path.join(plugins, "node_modules", "effect");
      yield* fileSystem.symlink(path.join(directory, "previous", "effect"), effect);

      yield* preparePlugins(directory);

      const server = realPackage(
        createRequire(new URL("../../src/plugins/plugins.ts", import.meta.url)),
        "effect",
      );
      const linked = yield* fileSystem.realPath(effect);
      assert.deepStrictEqual(Option.some(linked), server);
      const installs = yield* fileSystem.readDirectory(path.join(plugins, ".installs"));
      assert.sameMembers(installs, ["current", "in-progress"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const echo = "usine-plugin-echo";
const names = { [echo]: PluginName.make("echo") };
const manifest = {
  private: true,
  dependencies: { [echo]: "1.2.3" },
  overrides: { semver: "7.0.0" },
  usine: { plugins: names },
};

/** Creates an instance whose `plugins` folder has `manifest` and an install that isn't a link. */
const pluginsFixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usine-plugins-" });
  const plugins = path.join(directory, "plugins");
  yield* fileSystem.makeDirectory(path.join(plugins, "node_modules", echo), { recursive: true });
  yield* fileSystem.writeFileString(path.join(plugins, "package.json"), jsonKey(manifest));
  yield* fileSystem.writeFileString(path.join(plugins, "package-lock.json"), "{}");
  return { directory, plugins };
});

const stage = Effect.fnUntraced(function* (directory: string) {
  const snapshot = yield* readSnapshot(directory);
  return yield* stagePlugins(directory, snapshot);
});

/** What the `plugins` folder holds, except the installs that aren't current. */
const stateOf = Effect.fnUntraced(function* (plugins: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return {
    entries: yield* fileSystem.readDirectory(plugins, { recursive: true }),
    manifest: yield* fileSystem.readFileString(path.join(plugins, "package.json")),
    lockfile: yield* fileSystem.readFileString(path.join(plugins, "package-lock.json")),
    modules: yield* fileSystem.realPath(path.join(plugins, "node_modules")),
  };
});

describe("stagePlugins", () => {
  it.live(
    "puts the folder back when the step after the switch fails, from a folder or a link",
    () =>
      Effect.gen(function* () {
        const { directory, plugins } = yield* pluginsFixture;
        const uninstall = (last: Effect.Effect<void, string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const staged = yield* stage(directory);
              yield* staged.uninstall(echo);
              yield* staged.commit({ names: {}, check: Effect.void, last });
            }),
          );
        const state = stateOf(plugins);

        const first = yield* state;
        const failure = yield* uninstall(Effect.fail("the store refused")).pipe(Effect.flip);
        assert.strictEqual(failure, "the store refused");
        const restored = yield* state;
        assert.deepStrictEqual(restored, first);

        yield* uninstall(Effect.void);
        const linked = yield* state;
        assert.notStrictEqual(linked.modules, first.modules);
        assert.notStrictEqual(linked.lockfile, first.lockfile);
        yield* uninstall(Effect.fail("the store refused")).pipe(Effect.flip);
        const relinked = yield* state;
        assert.deepStrictEqual(relinked, linked);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );

  it.live("changes nothing when the current install can't be read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { directory, plugins } = yield* pluginsFixture;
      const first = yield* stateOf(plugins);
      const unreadable = {
        ...fileSystem,
        readLink: (file: string) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readLink",
              pathOrDescriptor: file,
            }),
          ),
      };
      const error = yield* stage(directory).pipe(
        Effect.flatMap((staged) => staged.commit({ names, check: Effect.void, last: Effect.void })),
        Effect.scoped,
        Effect.provideService(FileSystem.FileSystem, unreadable),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "PluginsFolderError");
      const after = yield* stateOf(plugins);
      assert.deepStrictEqual(after, first);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the folder and the entry together when the command is interrupted", () =>
    Effect.gen(function* () {
      const { directory } = yield* pluginsFixture;
      const removed = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();
      const staged = yield* stage(directory);
      // The store commits the removal of the entry, and then answers.
      const last = Deferred.succeed(removed, undefined).pipe(
        Effect.andThen(Deferred.await(answered)),
      );
      const command = yield* staged
        .commit({ names: {}, check: Effect.void, last })
        .pipe(Effect.forkChild);
      yield* Deferred.await(removed);
      const interruption = yield* command.pipe(Fiber.interrupt, Effect.forkChild);
      yield* Effect.sleep("50 millis");
      yield* Deferred.succeed(answered, undefined);
      yield* Fiber.join(interruption);
      const { usine } = yield* readPluginsManifest(directory);
      assert.deepStrictEqual(usine.plugins, {});
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses the second of two changes that overlap while the first one switches", () =>
    Effect.gen(function* () {
      const { directory } = yield* pluginsFixture;
      const checking = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const first = yield* stage(directory);
      const second = yield* stage(directory);
      const theirs = { [echo]: PluginName.make("theirs") };
      const winner = yield* Effect.forkChild(
        first.commit({
          names: theirs,
          check: Deferred.succeed(checking, undefined).pipe(
            Effect.andThen(Deferred.await(checked)),
          ),
          last: Effect.void,
        }),
      );
      yield* Deferred.await(checking);
      const loser = yield* Effect.forkChild(
        second.commit({ names: {}, check: Effect.void, last: Effect.void }).pipe(Effect.flip),
      );
      const early = yield* Fiber.join(loser).pipe(Effect.timeoutOption("500 millis"));
      assert.deepStrictEqual(early, Option.none());
      yield* Deferred.succeed(checked, undefined);
      yield* Fiber.join(winner);
      const error = yield* Fiber.join(loser);
      assert.strictEqual(error.reason, "another command changed it");
      const { usine } = yield* readPluginsManifest(directory);
      assert.deepStrictEqual(usine.plugins, theirs);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the fields of npm, and the change of another command", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { directory, plugins } = yield* pluginsFixture;
      const staged = yield* stage(directory);
      const other = yield* stage(directory);
      yield* staged.commit({ names, check: Effect.void, last: Effect.void });
      const written = yield* readPluginsManifest(directory);
      assert.deepStrictEqual(written.overrides, manifest.overrides);

      const before = yield* fileSystem.readFileString(path.join(plugins, "package.json"));
      const error = yield* other
        .commit({ names: {}, check: Effect.void, last: Effect.void })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "another command changed it");
      const after = yield* fileSystem.readFileString(path.join(plugins, "package.json"));
      assert.strictEqual(after, before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("readPluginsManifest", () => {
  for (const [problem, changed] of [
    ["a key that isn't a package name", { dependencies: { "not a package name": "1.0.0" } }],
    ["a misspelled key of usine", { usine: { plugins: names, plguins: {} } }],
  ] as const) {
    it.live(`refuses ${problem}`, () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { directory, plugins } = yield* pluginsFixture;
        yield* fileSystem.writeFileString(
          path.join(plugins, "package.json"),
          jsonKey({ ...manifest, ...changed }),
        );
        const error = yield* readPluginsManifest(directory).pipe(Effect.flip);
        assert.strictEqual(error._tag, "PluginsFolderError");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }
});
