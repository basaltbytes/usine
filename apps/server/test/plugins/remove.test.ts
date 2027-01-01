// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { PluginName } from "@usine/core/plugin";
import { Effect, FileSystem, Path } from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { declarePlugin } from "../../src/plugins/entry.ts";
import { readPlugins } from "../../src/plugins/list.ts";
import { loadCandidate } from "../../src/plugins/loader.ts";
import { loaderInput } from "../../src/plugins/plugins.ts";
import { removePlugin } from "../../src/plugins/remove.ts";
import { linkServerPackages, writePlugin } from "./fixture.ts";

const packageName = "usine-plugin-echo";

describe("removePlugin", () => {
  it.live(
    "keeps the entry and the package when the plugins folder can't change",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fileSystem.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-remove-",
        });
        const directory = InstanceDirectory.make(folder);
        const plugins = path.join(directory, "plugins");
        const modules = path.join(plugins, "node_modules");
        linkServerPackages(modules);
        writePlugin(modules, packageName, { name: "echo", range: "*" });
        yield* fileSystem.writeFileString(
          path.join(plugins, "package.json"),
          jsonKey({
            private: true,
            dependencies: { [packageName]: "1.2.3" },
            usine: { plugins: { [packageName]: "echo" } },
          }),
        );
        const input = yield* loaderInput(directory, []);
        const load = yield* loadCandidate(input, packageName);
        assert(load._tag === "Loaded");
        yield* declarePlugin(directory, load, Effect.succeedSome("greeting: hello\n"));
        const echo = readPlugins(directory).pipe(
          Effect.map((listed) => listed.filter(({ name }) => name === "echo")),
        );
        const before = yield* echo;
        assert.deepStrictEqual(
          before.map(({ declared, installed }) => [declared, installed]),
          [[true, true]],
        );

        const obstacle = path.join(plugins, "package-lock.json.new");
        yield* fileSystem.makeDirectory(obstacle);
        const name = PluginName.make("echo");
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
});
