// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { PluginName } from "@usine/core/plugin";
import { Deferred, Effect, Fiber, FileSystem, Logger, Option, Path, type Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { declarePlugin } from "../../src/plugins/entry.ts";
import { exclusively } from "../../src/plugins/folder.ts";
import { readDeclaredPlugins } from "../../src/plugins/plugins.ts";
import { removePlugin } from "../../src/plugins/remove.ts";
import { echoName, echoPackage, undeclaredEcho } from "./echo.ts";
import { type FixtureOptions, linkServerPackages, writePlugin } from "./fixture.ts";

const packageOf = (name: string) => `usine-plugin-${name}`;
const checked = PluginName.make("checked");
const broken = PluginName.make("broken");
const missing = PluginName.make("missing");

const config = Effect.fnUntraced(function* (
  directory: InstanceDirectory,
  ...args: ReadonlyArray<string>
) {
  const command = yield* parseConfigCommand(args);
  yield* configCommand(directory, command);
});

/** An instance without a store, which has the echo plugin without an entry. */
const notImported = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { directory, plugins, installation, load } = yield* undeclaredEcho;
  const agents = path.join(directory, "agents");
  yield* fileSystem.makeDirectory(agents);
  const writeAgent = (prompt: string) =>
    fileSystem.writeFileString(
      path.join(agents, "developer.md"),
      `---\nharness: codex\nmodel: gpt-6.1-sol\n---\n${prompt}\n`,
    );
  yield* writeAgent("Implement the issue.");
  const loops = path.join(directory, "projects", "demo", "loops");
  yield* fileSystem.makeDirectory(loops, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(loops, "implement.md"),
    "---\ntrigger: { on: github.issue, if: 'true' }\nagent: developer\n---\nImplement it.\n",
  );
  const file = path.join(directory, "usine.yaml");

  /** Writes a `usine.yaml` that declares `entries`, each with the package of its plugin. */
  const declare = (entries: Readonly<Record<string, Schema.JsonObject>>) =>
    fileSystem.writeFileString(
      file,
      jsonKey({
        version: 2,
        projects: [{ id: "demo", name: "Demo", repositories: ["acme/demo"] }],
        repos: [{ name: "acme/demo" }],
        plugins: Object.fromEntries(
          Object.entries(entries).map(([name, entry]) => [
            name,
            { package: packageOf(name), ...entry },
          ]),
        ),
      }),
    );

  /** Installs the plugin `name` in the `plugins` folder, beside echo. */
  const install = Effect.fnUntraced(function* (name: PluginName, options: FixtureOptions) {
    writePlugin(path.join(plugins, "node_modules"), packageOf(name), {
      name,
      range: "*",
      ...options,
    });
    yield* fileSystem.writeFileString(
      path.join(plugins, "package.json"),
      jsonKey({
        private: true,
        dependencies: { [echoPackage]: "1.2.3", [packageOf(name)]: "1.2.3" },
        usine: { plugins: { [echoPackage]: echoName, [packageOf(name)]: name } },
      }),
    );
  });

  /** The entries that the store has, once `usine.yaml` is gone. */
  const stored = fileSystem.remove(file).pipe(Effect.andThen(readDeclaredPlugins(directory)));

  return {
    directory,
    writeAgent,
    declare,
    install,
    stored,
    declareEcho: <E, R>(write: Effect.Effect<Option.Option<string>, E, R>) =>
      declarePlugin(directory, load, installation, write),
  };
});

const saved = Effect.succeedSome("greeting: hello\n");

describe("a change of the plugins before the first import", { timeout: 60_000 }, () => {
  // The settings check of the plugin to remove ran on empty settings, and refused its removal.
  it.live("checks the settings of the plugins that stay, not of the one that it removes", () =>
    Effect.gen(function* () {
      const { directory, declare, install, declareEcho, stored } = yield* notImported;
      yield* install(checked, { checksGreeting: true });
      yield* declare({ [checked]: {} });
      const refused = yield* Effect.all([
        Effect.flip(removePlugin(directory, echoName)),
        Effect.flip(declareEcho(saved)),
      ]);
      for (const error of refused) {
        assert(error._tag === "ConfigurationInvalid");
        assert.include(error.problems[0].message, "Set a greeting.");
      }
      yield* declare({ [checked]: { greeting: "hello" } });
      yield* removePlugin(directory, checked);
      const entries = yield* stored;
      assert.deepStrictEqual(entries, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The change also stores the other entries of `usine.yaml`. An entry that its plugin didn't check
  // can be one that it refuses once it loads, and then no command reads the configuration. The
  // refusal came after npm, or after the editor, whose text was lost. It also stopped the removal
  // of the plugin that doesn't load.
  it.live(
    "refuses an entry whose installed plugin doesn't load before the editor or npm runs",
    () =>
      Effect.gen(function* () {
        const { directory, declare, install, declareEcho, stored } = yield* notImported;
        yield* install(broken, { prelude: 'throw new Error("not built");' });
        yield* declare({ [broken]: {}, [missing]: {} });
        const started: Array<string> = [];
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const recording = ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand") started.push(command.command);
          return spawner.spawn(command);
        });
        const editor = Effect.sync(() => started.push("editor")).pipe(Effect.andThen(saved));
        // npm uninstalls the package of echo, and the missing plugin has no package.
        const refused = yield* Effect.all([
          Effect.flip(declareEcho(editor)),
          Effect.flip(removePlugin(directory, echoName)),
          Effect.flip(removePlugin(directory, missing)),
        ]).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recording));
        for (const error of refused) {
          assert(error._tag === "PluginCommandError");
          assert.include(error.message, "The installed plugin doesn't load");
        }
        assert.deepStrictEqual(started, []);
        yield* removePlugin(directory, broken);
        const entries = yield* stored;
        assert.deepStrictEqual(entries, [
          { name: missing, entry: { package: packageOf(missing) } },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The removal checks the entries before it waits. Without a second check, it would store one that
  // the new version refuses.
  it.live.each([echoName, missing])(
    "stores no entry whose plugin is replaced while the removal of %s waits for the lock",
    (name) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { directory, declare } = yield* notImported;
        // The instance's own package.json lists this plugin, so `plugins` doesn't change with it.
        const modules = path.join(directory, "node_modules");
        const own = PluginName.make("own");
        linkServerPackages(modules);
        writePlugin(modules, packageOf(own), { name: own, range: "*" });
        yield* fileSystem.writeFileString(
          path.join(directory, "package.json"),
          jsonKey({ dependencies: { [packageOf(own)]: "^1.0.0" } }),
        );
        const entries = { [own]: { greeting: "hello" }, [missing]: {} };
        yield* declare(entries);
        const waiting = yield* Deferred.make<void>();
        const logger = Logger.make<unknown, void>(({ message }) => {
          if (
            Array.isArray(message) &&
            String(message[0]).startsWith("Waiting for another command")
          )
            Deferred.doneUnsafe(waiting, Effect.void);
        });
        const removal = yield* exclusively(
          directory,
          Effect.gen(function* () {
            const fiber = yield* removePlugin(directory, name).pipe(
              Effect.flip,
              Effect.withLogger(logger),
              Effect.forkDetach,
            );
            yield* Deferred.await(waiting);
            writePlugin(modules, packageOf(own), {
              name: own,
              range: "*",
              manifest: { version: "1.2.4" },
            });
            return fiber;
          }),
        );
        const error = yield* Fiber.join(removal);
        assert(error._tag === "PluginCommandError");
        assert.include(error.message, "Another command changed own.");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // A change that stored only the plugins would lose the agents and loops of the instance folder,
  // which no command reads after the first import.
  it.live.each(["removal", "declaration"])(
    "stores the same configuration in a %s as an import and then the change",
    (change) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const exportAfter = Effect.fnUntraced(function* (imported: boolean) {
          const { directory, declare, declareEcho } = yield* notImported;
          yield* declare({ [missing]: {} });
          if (imported) yield* config(directory, "log");
          if (change === "removal") yield* removePlugin(directory, missing);
          else yield* declareEcho(saved);
          const exported = path.join(directory, "exported");
          yield* config(directory, "export", exported);
          const files: Record<string, string> = {};
          for (const file of yield* fileSystem.readDirectory(exported, { recursive: true })) {
            const { type } = yield* fileSystem.stat(path.join(exported, file));
            if (type !== "File") continue;
            files[file] = yield* fileSystem.readFileString(path.join(exported, file));
          }
          return files;
        });
        const expected = yield* exportAfter(true);
        assert.includeMembers(Object.keys(expected), [
          "usine.yaml",
          "agents/developer.md",
          "projects/demo/loops/implement.md",
        ]);
        const together = yield* exportAfter(false);
        assert.deepStrictEqual(together, expected);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Any command that imports the files, such as `usine up`, made the save fail, and the text in the
  // editor was lost.
  it.live(
    "stores the entry when another command imports the same files while the editor is open",
    () =>
      Effect.gen(function* () {
        const { directory, declare, declareEcho, stored } = yield* notImported;
        yield* declare({ [missing]: {} });
        const declared = yield* declareEcho(config(directory, "log").pipe(Effect.andThen(saved)));
        // The import stored usine.yaml, so the command doesn't say that the declaration did.
        assert(Option.isSome(declared));
        assert.isFalse(declared.value.importedFolder);
        const entries = yield* stored;
        assert.sameDeepMembers(
          [...entries],
          [
            { name: missing, entry: { package: packageOf(missing) } },
            { name: echoName, entry: { package: echoPackage, greeting: "hello" } },
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The save has the files that it read before the editor opened. It would write them over the ones
  // that were imported meanwhile.
  it.live("stores no entry when another command imports other files while the editor is open", () =>
    Effect.gen(function* () {
      const { directory, writeAgent, declare, declareEcho, stored } = yield* notImported;
      yield* declare({ [missing]: {} });
      const error = yield* declareEcho(
        writeAgent("Fix the issue.").pipe(
          Effect.andThen(config(directory, "log")),
          Effect.andThen(saved),
        ),
      ).pipe(Effect.flip);
      assert.strictEqual(error._tag, "StaleRevision");
      const entries = yield* stored;
      assert.deepStrictEqual(entries, [{ name: missing, entry: { package: packageOf(missing) } }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
