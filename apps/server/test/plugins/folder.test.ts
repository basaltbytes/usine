// @module-tag timing
import { createRequire } from "node:module";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Option, Path } from "effect";
import { npmReason, preparePlugins } from "../../src/plugins/folder.ts";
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
