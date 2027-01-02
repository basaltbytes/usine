import { assert } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { PluginName } from "@usine/core/plugin";
import { Effect, FileSystem, Path } from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { readInstallation } from "../../src/plugins/folder.ts";
import { loadCandidate } from "../../src/plugins/loader.ts";
import { loaderInput } from "../../src/plugins/plugins.ts";
import { linkServerPackages, writePlugin } from "./fixture.ts";

export const echoPackage = "usine-plugin-echo";
export const echoName = PluginName.make("echo");

/** The `package.json` of a folder that `create-usine` makes with npm. */
export const scaffoldedManifest = jsonKey({
  scripts: { usine: "usine" },
  dependencies: { "@usine/server": "0.10.1" },
});

/** Installs another version of echo in the folder `plugins`, whose settings schema is `settings`. */
export const replaceEcho = Effect.fnUntraced(function* (plugins: string, settings: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const modules = path.join(plugins, "node_modules");
  // Node keeps the module of a path that it imported, so the replacement needs its own folder.
  const next = path.join(plugins, ".installs", "install-next", "node_modules");
  linkServerPackages(next);
  writePlugin(next, echoPackage, { range: "*", manifest: { version: "1.2.4" }, settings });
  yield* fileSystem.rename(modules, path.join(plugins, "replaced_modules"));
  yield* fileSystem.symlink(next, modules);
  const manifest = path.join(plugins, "package.json");
  const text = yield* fileSystem.readFileString(manifest);
  yield* fileSystem.writeFileString(manifest, text.replace("1.2.3", "1.2.4"));
});

/** Creates an instance that has the echo plugin in its `plugins` folder, without an entry. */
export const undeclaredEcho = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-echo-",
  });
  const directory = InstanceDirectory.make(folder);
  const plugins = path.join(directory, "plugins");
  const modules = path.join(plugins, "node_modules");
  linkServerPackages(modules);
  writePlugin(modules, echoPackage, { name: "echo", range: "*" });
  yield* fileSystem.writeFileString(
    path.join(plugins, "package.json"),
    jsonKey({
      private: true,
      dependencies: { [echoPackage]: "1.2.3" },
      usine: { plugins: { [echoPackage]: "echo" } },
    }),
  );
  const installation = yield* readInstallation(directory, echoPackage);
  const input = yield* loaderInput(directory, []);
  const load = yield* loadCandidate(input, echoPackage);
  assert(load._tag === "Loaded");
  return { directory, plugins, installation, load };
});
