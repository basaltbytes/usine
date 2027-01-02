// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { Effect, FileSystem, Option, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { declarePlugin } from "../../src/plugins/entry.ts";
import { readPlugins } from "../../src/plugins/list.ts";
import { readDeclaredPlugins } from "../../src/plugins/plugins.ts";
import { removePlugin } from "../../src/plugins/remove.ts";
import { storePath, storeVersion, writeOldStore } from "../support/old-store.ts";
import {
  echoName as name,
  echoPackage as packageName,
  scaffoldedManifest,
  undeclaredEcho,
} from "./echo.ts";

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

  // Each case is another check of the revision. Before the first import, the commit of the removal
  // refuses. After it, the plugin has no entry, so the removal only compares the revision.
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

  // Catches a migration without a backup between the install of a release and its first start.
  it.live(
    "changes nothing when the runtime store is from an older version",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* undeclaredEcho;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.writeFileString(`${directory}/package.json`, scaffoldedManifest);
        yield* writeOldStore(directory);
        const error = yield* removePlugin(directory, name).pipe(Effect.flip);
        assert(error._tag === "ConfigCommandError");
        assert.include(error.message, "Run npm run usine -- up first.");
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
