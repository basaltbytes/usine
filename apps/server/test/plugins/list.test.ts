// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { Effect, FileSystem, Option, Path } from "effect";
import { readPlugins } from "../../src/plugins/list.ts";
import { linkServerPackages, writePlugin } from "./fixture.ts";

describe("readPlugins", () => {
  it.live(
    "names undeclared plugins of the instance by their manifest, and reads no copy of a missing one",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usine-list-" });
        const directory = InstanceDirectory.make(folder);
        const modules = path.join(directory, "node_modules");
        linkServerPackages(modules);
        const range = "*";
        writePlugin(modules, "echo", { name: "echo", range });
        writePlugin(modules, "usine-plugin-tracker", { name: "issues", range });
        // The plugins folder lists this package from a repository, and has no node_modules.
        writePlugin(modules, "usine-plugin-missing", { name: "missing", range });
        yield* fileSystem.writeFileString(
          path.join(directory, "package.json"),
          jsonKey({ dependencies: { echo: "1.2.3", "usine-plugin-tracker": "1.2.3" } }),
        );
        const plugins = path.join(directory, "plugins");
        yield* fileSystem.makeDirectory(plugins);
        yield* fileSystem.writeFileString(
          path.join(plugins, "package.json"),
          jsonKey({
            private: true,
            dependencies: { "usine-plugin-missing": "github:acme/missing" },
            usine: { plugins: { "usine-plugin-missing": "missing" } },
          }),
        );

        const listed = yield* readPlugins(directory);

        assert.deepStrictEqual(
          listed
            .filter(({ place }) => place !== "server")
            .map(({ name, package: packageName, version, installed }) => [
              name,
              packageName,
              Option.getOrNull(version),
              installed,
            ]),
          [
            ["missing", "usine-plugin-missing", null, false],
            ["echo", "echo", "1.2.3", true],
            ["issues", "usine-plugin-tracker", "1.2.3", true],
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
