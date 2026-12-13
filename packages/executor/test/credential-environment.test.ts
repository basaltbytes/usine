// @module-tag git
// @module-tag timing
// The test runs the real git and gh binaries with the credential environment and standard input.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Config, Effect, FileSystem } from "effect";
import { credentialEnvironment, GH_CONFIG, ghHostsConfig } from "../src/credential-environment.ts";

const ghOnPath = spawnSync("gh", ["--version"]).error === undefined;

/** Writes the credential files of `token` for `username`, as the local executor does. */
const credentialFiles = (token: string, username: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-credential-test-" });
    yield* fs.writeFileString(`${directory}/token`, token);
    yield* fs.writeFileString(`${directory}/config.yml`, GH_CONFIG);
    yield* fs.writeFileString(`${directory}/hosts.yml`, ghHostsConfig(token, username));
    const path = yield* Config.String("PATH").pipe(Config.withDefault(""));
    return {
      ...credentialEnvironment(directory, username),
      PATH: path,
      HOME: directory,
      GIT_CONFIG_NOSYSTEM: "1",
    };
  });

describe("credential environment", () => {
  it.live.each(["x-access-token", "octocat"])(
    "gives git the token with the user name %s",
    (username) =>
      Effect.gen(function* () {
        const env = yield* credentialFiles("gho_test-token", username);
        const filled = spawnSync("git", ["credential", "fill"], {
          env,
          input: "protocol=https\nhost=github.com\n\n",
          encoding: "utf8",
        });
        assert.strictEqual(filled.status, 0, filled.stderr);
        assert.include(filled.stdout, `username=${username}\n`);
        assert.include(filled.stdout, "password=gho_test-token\n");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("gives gh the token of the user name in hosts.yml", (context) =>
    Effect.gen(function* () {
      context.skip(!ghOnPath, "gh is not on PATH; this test runs the real gh binary");
      const env = yield* credentialFiles("gho_test-token", "octocat");
      const token = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], {
        env,
        encoding: "utf8",
      });
      assert.strictEqual(token.status, 0, token.stderr);
      assert.strictEqual(token.stdout.trim(), "gho_test-token");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
