// @module-tag git
// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { PluginName } from "@usine/core/plugin";
import { Effect, FileSystem, Option, Path, Result, type Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { runCommand } from "../../src/command.ts";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { addPlugin } from "../../src/plugins/add.ts";
import { readPlugins } from "../../src/plugins/list.ts";
import { readDeclaredPlugins } from "../../src/plugins/plugins.ts";
import { removePlugin } from "../../src/plugins/remove.ts";
import { type PluginSource, sourceText } from "../../src/plugins/source.ts";
import { echoName, echoPackage } from "./echo.ts";
import { writePlugin } from "./fixture.ts";

const mirrorName = PluginName.make("mirror");
const mirrorPackage = "usine-plugin-mirror";

const config = Effect.fnUntraced(function* (
  directory: InstanceDirectory,
  ...args: ReadonlyArray<string>
) {
  const command = yield* parseConfigCommand(args);
  yield* configCommand(directory, command);
});

const add = (directory: InstanceDirectory, source: PluginSource) =>
  addPlugin<never, never>(directory, source, Option.none());

/** Adds the plugin of `source` with `greeting` in its entry. */
const addDeclared = (directory: InstanceDirectory, source: PluginSource, greeting: Schema.Json) =>
  addPlugin(
    directory,
    source,
    Option.some(() => Effect.succeedSome(`greeting: ${jsonKey(greeting)}\n`)),
  );

/** Returns a `usine.yaml` that declares echo with `greeting`. */
const declaringEcho = (greeting: Schema.Json) =>
  jsonKey({
    version: 2,
    repos: [],
    plugins: { [echoName]: { package: echoPackage, greeting } },
  });

/** Returns which of echo and mirror have their package in the `plugins` folder. */
const installedPlugins = (directory: InstanceDirectory) =>
  readPlugins(directory).pipe(
    Effect.map((plugins) =>
      plugins
        .filter(({ place, installed }) => place === "plugins" && installed)
        .map(({ name }) => name),
    ),
  );

/** Creates a Git repository in `root` that has the plugin `name`, and returns its source. */
const pluginRepository = Effect.fnUntraced(function* (
  root: string,
  name: string,
  packageName: string,
) {
  const folder = writePlugin(root, packageName, { name, range: "*" });
  const git = (...args: ReadonlyArray<string>) => runCommand("git", args, folder, "30 seconds");
  yield* git("init", "--quiet");
  yield* git("add", "-A");
  yield* git(
    "-c",
    "user.name=usine",
    "-c",
    "user.email=usine@example.com",
    "commit",
    "--quiet",
    "-m",
    "Create the plugin",
  );
  return {
    _tag: "Git",
    repository: `git+file://${folder}`,
    ref: Option.none(),
  } satisfies PluginSource;
});

/**
 * Creates an instance that has only the two files of the `plugins` folder that are committed, for
 * echo and mirror, and a folder `incoming` to import.
 */
const missingPackages = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const created = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-restore-",
  });
  const root = yield* fileSystem.realPath(created);
  const repositories = path.join(root, "repositories");
  const echo = yield* pluginRepository(repositories, echoName, echoPackage);
  const mirror = yield* pluginRepository(repositories, mirrorName, mirrorPackage);
  const first = InstanceDirectory.make(path.join(root, "first"));
  yield* fileSystem.makeDirectory(first);
  yield* add(first, echo);
  yield* add(first, mirror);

  const directory = InstanceDirectory.make(path.join(root, "second"));
  const plugins = path.join(directory, "plugins");
  yield* fileSystem.makeDirectory(plugins, { recursive: true });
  for (const file of ["package.json", "package-lock.json"]) {
    yield* fileSystem.copyFile(path.join(first, "plugins", file), path.join(plugins, file));
  }
  const incoming = path.join(root, "incoming");
  yield* fileSystem.makeDirectory(path.join(incoming, "agents"), { recursive: true });
  const importEcho = Effect.fnUntraced(function* (greeting: Schema.Json) {
    yield* fileSystem.writeFileString(path.join(incoming, "usine.yaml"), declaringEcho(greeting));
    yield* config(directory, "import", incoming);
  });
  return { directory, mirror, importEcho, exported: path.join(root, "exported") };
});

describe("a change that restores the package of another plugin", { timeout: 120_000 }, () => {
  // The change installed a package that refuses the entry stored while it was missing, and then no
  // command could read the configuration.
  it.live("adds no plugin while the restored one refuses its entry", () =>
    Effect.gen(function* () {
      const { directory, mirror, importEcho, exported } = yield* missingPackages;
      yield* importEcho(17);
      const error = yield* add(directory, mirror).pipe(Effect.flip);
      assert(error._tag === "PluginNotInstalledError");
      assert.strictEqual(error.source, sourceText(mirror));
      assert.include(error.reason, "plugins.echo.greeting: Expected string");
      const refused = yield* installedPlugins(directory);
      assert.deepStrictEqual(refused, []);
      yield* config(directory, "export", exported);

      yield* importEcho("hello");
      yield* add(directory, mirror);
      const restored = yield* installedPlugins(directory);
      assert.sameMembers(restored, [echoName, mirrorName]);
      yield* config(directory, "export", exported);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("removes no plugin while the restored one refuses its entry", () =>
    Effect.gen(function* () {
      const { directory, importEcho, exported } = yield* missingPackages;
      yield* importEcho(17);
      const error = yield* removePlugin(directory, mirrorName).pipe(Effect.flip);
      assert(error._tag === "PluginNotRemovedError");
      assert.include(error.message, "plugins.echo.greeting: Expected string");
      const listed = yield* readPlugins(directory);
      assert.isTrue(listed.some(({ name }) => name === mirrorName));
      const refused = yield* installedPlugins(directory);
      assert.deepStrictEqual(refused, []);
      yield* config(directory, "export", exported);

      yield* importEcho("hello");
      yield* removePlugin(directory, mirrorName);
      const restored = yield* installedPlugins(directory);
      assert.deepStrictEqual(restored, [echoName]);
      yield* config(directory, "export", exported);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Two plugins that refuse their entries would otherwise each block the version that fixes the
  // other one.
  it.live("adds a plugin beside one that already refuses its entry", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { directory, mirror } = yield* missingPackages;
      yield* add(directory, mirror);
      // usine reads the entries of this file until the first import.
      yield* fileSystem.writeFileString(path.join(directory, "usine.yaml"), declaringEcho(17));
      const added = yield* add(directory, mirror);
      assert.strictEqual(added.plugin.origin.name, mirrorName);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("a refused change before the first import", { timeout: 120_000 }, () => {
  /** An instance without a store, whose `usine.yaml` `writeFile` writes. */
  const notImported = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { directory, mirror } = yield* missingPackages;
    yield* fileSystem.makeDirectory(path.join(directory, "agents"));
    const file = path.join(directory, "usine.yaml");
    const writeFile = (greeting: Schema.Json) =>
      fileSystem.writeFileString(file, declaringEcho(greeting));
    return { directory, mirror, writeFile };
  });

  const echoEntry = (greeting: Schema.Json) => ({
    name: echoName,
    entry: { package: echoPackage, greeting },
  });

  // The refused removal had stored `usine.yaml` as revision 1, and then no command read the
  // corrected file.
  it.live("removes a plugin once usine.yaml is corrected", () =>
    Effect.gen(function* () {
      const { directory, writeFile } = yield* notImported;
      yield* writeFile(17);
      const error = yield* removePlugin(directory, mirrorName).pipe(Effect.flip);
      assert(error._tag === "PluginNotRemovedError");
      assert.include(error.message, "plugins.echo.greeting: Expected string");

      yield* writeFile("corrected");
      const pending = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(pending, [echoEntry("corrected")]);
      yield* removePlugin(directory, mirrorName);
      const restored = yield* installedPlugins(directory);
      assert.deepStrictEqual(restored, [echoName]);

      // The removal is also the first import: the file no longer counts.
      yield* writeFile("later");
      const stored = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(stored, [echoEntry("corrected")]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The check read the corrected file, and the removal stored the entry that it had read before.
  it.live("removes no plugin when usine.yaml is corrected while npm runs", () =>
    Effect.gen(function* () {
      const { directory, writeFile } = yield* notImported;
      yield* writeFile(17);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const correctingFirst = ChildProcessSpawner.make((command) =>
        (command._tag === "StandardCommand" && command.command === "npm"
          ? Effect.orDie(writeFile("corrected"))
          : Effect.void
        ).pipe(Effect.andThen(spawner.spawn(command))),
      );
      const error = yield* removePlugin(directory, mirrorName).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, correctingFirst),
        Effect.flip,
      );
      assert(error._tag === "PluginNotRemovedError");
      const pending = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(pending, [echoEntry("corrected")]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The refused entry had stored `usine.yaml` as revision 1, and then no command read the corrected
  // file.
  it.live("adds and declares a plugin once usine.yaml and its entry are corrected", () =>
    Effect.gen(function* () {
      const { directory, mirror, writeFile } = yield* notImported;
      yield* writeFile(17);
      const error = yield* addDeclared(directory, mirror, "hi").pipe(Effect.flip);
      assert(error._tag === "PluginNotInstalledError");
      assert.include(error.reason, "plugins.echo.greeting: Expected string");

      yield* writeFile("hello");
      const undeclared = yield* addDeclared(directory, mirror, 17);
      assert(Result.isFailure(undeclared.entry));
      assert(undeclared.entry.failure._tag === "ConfigurationInvalid");
      assert.include(
        undeclared.entry.failure.problems[0].message,
        "plugins.mirror.greeting: Expected string",
      );

      yield* writeFile("corrected");
      const pending = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(pending, [echoEntry("corrected")]);
      yield* addDeclared(directory, mirror, "hi");

      yield* writeFile("later");
      const stored = yield* readDeclaredPlugins(directory);
      assert.sameDeepMembers(
        [...stored],
        [
          echoEntry("corrected"),
          { name: mirrorName, entry: { package: mirrorPackage, greeting: "hi" } },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
