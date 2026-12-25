import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { codexComputerEnvironment } from "../../src/harness/codex/home.ts";

describe("usine's own Codex home on a member's computer", () => {
  it.effect("has the member's sign-in, and nothing else that they configured", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "codex-home-" });
      const member = `${home}/.codex`;
      yield* fs.makeDirectory(`${member}/rules`, { recursive: true });
      yield* fs.writeFileString(`${member}/rules/default.rules`, "");
      yield* fs.writeFileString(`${member}/config.toml`, "");
      const directory = `${home}/usine/codex`;
      const environment = { HOME: home, PATH: "/usr/bin" };
      // The member signs in after usine made the home.
      const prepared = yield* codexComputerEnvironment({ directory, environment });
      yield* fs.writeFileString(`${member}/auth.json`, "first");
      assert.deepInclude(prepared, { ...environment, CODEX_HOME: directory });
      const files = yield* fs.readDirectory(directory);
      assert.deepStrictEqual(files, ["auth.json"]);
      const signIn = yield* fs.readFileString(`${directory}/auth.json`);
      assert.strictEqual(signIn, "first");
      // Codex refreshes the sign-in in place, so the member's own Codex reads the new one.
      yield* fs.writeFileString(`${directory}/auth.json`, "refreshed");
      yield* codexComputerEnvironment({ directory, environment });
      const refreshed = yield* fs.readFileString(`${member}/auth.json`);
      assert.strictEqual(refreshed, "refreshed");
      const { mode } = yield* fs.stat(directory);
      assert.strictEqual(mode & 0o077, 0, "no other user reads the home");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("follows the member to another Codex home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "codex-home-" });
      const directory = `${home}/usine`;
      yield* codexComputerEnvironment({ directory, environment: { HOME: home } });
      yield* fs.makeDirectory(`${home}/work`);
      yield* fs.writeFileString(`${home}/work/auth.json`, "work");
      yield* codexComputerEnvironment({
        directory,
        environment: { HOME: home, CODEX_HOME: `${home}/work` },
      });
      const signIn = yield* fs.readFileString(`${directory}/auth.json`);
      assert.strictEqual(signIn, "work");
      const files = yield* fs.readDirectory(directory);
      assert.deepStrictEqual(files, ["auth.json"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
