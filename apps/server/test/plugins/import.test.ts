// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { Effect, Fiber, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { preparePlugins } from "../../src/plugins/folder.ts";
import { readDeclaredPlugins } from "../../src/plugins/plugins.ts";
import { echoName, echoPackage, replaceEcho, undeclaredEcho } from "./echo.ts";

const config = Effect.fnUntraced(function* (
  directory: InstanceDirectory,
  ...args: ReadonlyArray<string>
) {
  const command = yield* parseConfigCommand(args);
  yield* configCommand(directory, command);
});

const echoEntry = (greeting: string | number) => ({ package: echoPackage, greeting });

/** Returns a `usine.yaml` that declares echo. */
const declaringEcho = (greeting: string | number) =>
  jsonKey({ version: 2, repos: [], plugins: { [echoName]: echoEntry(greeting) } });

/** Creates the folder `folder` of a configuration without agents, and returns its `usine.yaml`. */
const configurationFile = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.join(folder, "agents"), { recursive: true });
  return path.join(folder, "usine.yaml");
});

describe("usine config import", { timeout: 60_000 }, () => {
  // The first import stored an entry that only the replaced plugin accepted, and then no command
  // could read the configuration.
  it.live("stores no first revision when the plugin is replaced while the folder is read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { directory, plugins } = yield* undeclaredEcho;
      const own = yield* configurationFile(directory);
      yield* fileSystem.writeFileString(own, declaringEcho("hello"));
      const incoming = path.join(directory, "incoming");
      const pipe = yield* configurationFile(incoming);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [pipe]));

      const importing = yield* config(directory, "import", incoming).pipe(
        Effect.flip,
        Effect.forkChild,
      );
      // Opening the pipe waits for its reader, which has loaded the plugin by then.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* fileSystem.open(pipe, { flag: "w" });
          yield* replaceEcho(plugins, 'greeting: Schema.Literal("hello")');
          yield* writer.writeAll(new TextEncoder().encode(declaringEcho("incompatible")));
        }),
      );
      const error = yield* Fiber.join(importing);
      assert.strictEqual(error._tag, "PluginCommandError");

      yield* config(directory, "export", path.join(directory, "exported"));
      const declared = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(declared, [{ name: echoName, entry: echoEntry("hello") }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The import didn't know the manifest of a plugin without an entry, so it stored an entry that the
  // next command, which did, couldn't read.
  it.live("stores no entry that the installed plugin refuses", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { directory } = yield* undeclaredEcho;
      yield* config(directory, "log");
      const incoming = path.join(directory, "incoming");
      const file = yield* configurationFile(incoming);
      yield* fileSystem.writeFileString(file, declaringEcho(17));
      const error = yield* config(directory, "import", incoming).pipe(Effect.flip);
      assert(error._tag === "ConfigurationInvalid");
      assert.include(error.problems[0].message, "plugins.echo.greeting: Expected string");

      yield* config(directory, "export", path.join(directory, "exported"));
      const refused = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(refused, []);

      yield* fileSystem.writeFileString(file, declaringEcho("hello"));
      yield* config(directory, "import", incoming);
      const declared = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(declared, [{ name: echoName, entry: echoEntry("hello") }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The import stored an entry without a check, and after the next start repaired the links, no
  // command could read the configuration.
  it.live("stores no entry of an installed plugin that doesn't load", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { directory, plugins } = yield* undeclaredEcho;
      yield* config(directory, "log");
      // The server moved, and hasn't started since.
      const oldEffect = path.join(directory, "old-server", "effect");
      yield* fileSystem.makeDirectory(oldEffect, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(oldEffect, "package.json"),
        jsonKey({ name: "effect", version: "4.0.0" }),
      );
      const link = path.join(plugins, "node_modules", "effect");
      yield* fileSystem.remove(link);
      yield* fileSystem.symlink(oldEffect, link);

      const incoming = path.join(directory, "incoming");
      const file = yield* configurationFile(incoming);
      yield* fileSystem.writeFileString(file, declaringEcho(17));
      const error = yield* config(directory, "import", incoming).pipe(Effect.flip);
      assert(error._tag === "PluginCommandError");
      assert.include(error.message, "it would load a second copy of effect");

      yield* preparePlugins(directory);
      yield* config(directory, "export", path.join(directory, "exported"));
      const refused = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(refused, []);

      yield* fileSystem.writeFileString(file, declaringEcho("hello"));
      yield* config(directory, "import", incoming);
      const declared = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(declared, [{ name: echoName, entry: echoEntry("hello") }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("stores the entry of a plugin whose package is missing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { directory, plugins } = yield* undeclaredEcho;
      yield* fileSystem.remove(path.join(plugins, "node_modules"), { recursive: true });
      const incoming = path.join(directory, "incoming");
      const file = yield* configurationFile(incoming);
      yield* fileSystem.writeFileString(file, declaringEcho("hello"));
      yield* config(directory, "import", incoming);
      const declared = yield* readDeclaredPlugins(directory);
      assert.deepStrictEqual(declared, [{ name: echoName, entry: echoEntry("hello") }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
