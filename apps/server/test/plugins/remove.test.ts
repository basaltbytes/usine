// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { PluginName } from "@usine/core/plugin";
import { Effect, FileSystem, Option, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { declarePlugin } from "../../src/plugins/entry.ts";
import { readPlugins } from "../../src/plugins/list.ts";
import { readDeclaredPlugins } from "../../src/plugins/plugins.ts";
import { removePlugin } from "../../src/plugins/remove.ts";
import { storePath, storeVersion, writeOldStore } from "../support/old-store.ts";
import { echoName as name, echoPackage as packageName, undeclaredEcho } from "./echo.ts";
import { writePlugin } from "./fixture.ts";

const listedEcho = (directory: InstanceDirectory) =>
  readPlugins(directory).pipe(
    Effect.map((listed) => listed.filter((plugin) => plugin.name === name)),
  );

describe("removePlugin", () => {
  it.live(
    "keeps the entry and the package when the plugins folder can't change",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { directory, plugins, installation, load } = yield* undeclaredEcho;
        yield* declarePlugin(
          directory,
          load,
          installation,
          Effect.succeedSome("greeting: hello\n"),
        );
        const echo = listedEcho(directory);
        const before = yield* echo;
        assert.deepStrictEqual(
          before.map(({ declared, installed }) => [declared, installed]),
          [[true, true]],
        );

        const obstacle = path.join(plugins, "package-lock.json.new");
        yield* fileSystem.makeDirectory(obstacle);
        const error = yield* removePlugin(directory, name).pipe(Effect.flip);
        assert.strictEqual(error._tag, "PluginsFolderError");
        const after = yield* echo;
        assert.deepStrictEqual(after, before);

        yield* fileSystem.remove(obstacle, { recursive: true });
        yield* removePlugin(directory, name);
        const removed = yield* echo;
        assert.deepStrictEqual(removed, []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );

  it.live(
    "leaves no entry for a plugin that is removed while the editor is open",
    () =>
      Effect.gen(function* () {
        const { directory, installation, load } = yield* undeclaredEcho;
        const error = yield* declarePlugin(
          directory,
          load,
          installation,
          removePlugin(directory, name).pipe(Effect.as(Option.some("greeting: hello\n"))),
        ).pipe(Effect.flip);
        assert.strictEqual(error._tag, "PluginCommandError");
        const listed = yield* listedEcho(directory);
        assert.deepStrictEqual(listed, []);
        const declared = yield* readDeclaredPlugins(directory);
        assert.deepStrictEqual(declared, []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );

  // Before the first import, the removal stores a revision of its own. After it, the plugin has no
  // entry to remove.
  it.live.each(["before", "after"])(
    "keeps the entry that is saved while npm uninstalls the package, %s the first import",
    (time) =>
      Effect.gen(function* () {
        const { directory, installation, load } = yield* undeclaredEcho;
        if (time === "after") {
          const log = yield* parseConfigCommand(["log"]);
          yield* configCommand(directory, log);
        }
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const save = yield* Effect.cached(
          declarePlugin(
            directory,
            load,
            installation,
            Effect.succeedSome("greeting: just-saved\n"),
          ).pipe(Effect.orDie, Effect.provide(NodeServices.layer)),
        );
        const savingFirst = ChildProcessSpawner.make((command) =>
          (command._tag === "StandardCommand" && command.command === "npm"
            ? save
            : Effect.void
          ).pipe(Effect.andThen(spawner.spawn(command))),
        );
        const error = yield* removePlugin(directory, name).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, savingFirst),
          Effect.flip,
        );
        assert.strictEqual(error._tag, "StaleRevision");
        const declared = yield* readDeclaredPlugins(directory);
        assert.deepStrictEqual(declared, [
          { name, entry: { package: packageName, greeting: "just-saved" } },
        ]);
        const listed = yield* listedEcho(directory);
        assert.deepStrictEqual(
          listed.map(({ installed }) => installed),
          [true],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );

  // A removal before the first import also stores `usine.yaml`. An entry that no plugin checked can be
  // one that its plugin refuses once it loads, and then no command reads the configuration.
  it.live(
    "stores no entry of usine.yaml whose installed plugin doesn't load",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { directory, plugins } = yield* undeclaredEcho;
        const broken = PluginName.make("broken");
        const missing = PluginName.make("missing");
        const entryOf = (plugin: PluginName) => ({ package: `usine-plugin-${plugin}` });
        writePlugin(path.join(plugins, "node_modules"), entryOf(broken).package, {
          name: broken,
          range: "*",
          prelude: 'throw new Error("not built");',
        });
        yield* fileSystem.writeFileString(
          path.join(plugins, "package.json"),
          jsonKey({
            private: true,
            dependencies: { [packageName]: "1.2.3", [entryOf(broken).package]: "1.2.3" },
            usine: { plugins: { [packageName]: name, [entryOf(broken).package]: broken } },
          }),
        );
        yield* fileSystem.makeDirectory(path.join(directory, "agents"));
        yield* fileSystem.writeFileString(
          path.join(directory, "usine.yaml"),
          jsonKey({
            version: 2,
            repos: [],
            plugins: { [broken]: entryOf(broken), [missing]: entryOf(missing) },
          }),
        );
        // npm uninstalls the package of echo, and the other one has no package.
        for (const other of [name, missing]) {
          const error = yield* removePlugin(directory, other).pipe(Effect.flip);
          assert(error._tag === "PluginCommandError");
          assert.include(error.message, "The installed plugin doesn't load");
        }
        yield* removePlugin(directory, broken);
        yield* fileSystem.remove(path.join(directory, "usine.yaml"));
        const stored = yield* readDeclaredPlugins(directory);
        assert.deepStrictEqual(stored, [{ name: missing, entry: entryOf(missing) }]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );

  // Catches a migration without a backup between the install of a release and its first start.
  it.live(
    "changes nothing when the runtime store is from an older version",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* undeclaredEcho;
        yield* writeOldStore(directory);
        const error = yield* removePlugin(directory, name).pipe(Effect.flip);
        assert.strictEqual(error._tag, "ConfigCommandError");
        const version = yield* storeVersion(storePath(directory));
        assert.strictEqual(version, "old");
        const listed = yield* listedEcho(directory);
        assert.deepStrictEqual(
          listed.map(({ installed }) => installed),
          [true],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );
});
