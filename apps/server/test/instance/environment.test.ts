// @module-tag timing
// This Node boundary needs synchronous filesystem operations that FileSystem does not expose.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { PersonalToken, personalTokenLayer } from "@usine/github/identity/personal";
import { Config, ConfigProvider, Effect, Layer, Option } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { afterEach, assert, describe, it } from "@effect/vitest";
import { instanceEnvironment } from "../../src/instance/environment.ts";

const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const instanceFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), "usine-environment-"));
  folders.push(folder);
  return InstanceDirectory.make(folder);
};

const shell = ConfigProvider.fromEnv({ env: { TOKEN_B: "from-shell" } });

const read = (
  directory: InstanceDirectory,
  names: ReadonlyArray<string>,
  environment: ConfigProvider.ConfigProvider = shell,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* instanceEnvironment(directory, environment);
      return yield* Effect.forEach(names, (name) =>
        Config.option(Config.String(name)).parse(provider),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

describe("instance environment", () => {
  it.live(
    "fills the variables that the environment lacks from .env, and keeps the ones it sets",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        writeFileSync(
          join(directory, ".env"),
          ["# gateway", "export TOKEN_A=from-file", 'TOKEN_B="from-file"', ""].join("\n"),
        );

        const [a, b, absent] = yield* Effect.promise(() =>
          read(directory, ["TOKEN_A", "TOKEN_B", "TOKEN_C"]),
        );

        assert.deepStrictEqual(a, Option.some("from-file"));
        assert.deepStrictEqual(b, Option.some("from-shell"));
        assert.deepStrictEqual(absent, Option.none());
      }),
  );

  it.live(
    "fills a variable from .env when the environment sets only a longer name it prefixes",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        writeFileSync(join(directory, ".env"), "TOKEN=from-file\nTOKEN_OTHER=from-file\n");
        const environment = ConfigProvider.fromEnv({ env: { TOKEN_OTHER: "from-shell" } });

        const [token, other] = yield* Effect.promise(() =>
          read(directory, ["TOKEN", "TOKEN_OTHER"], environment),
        );

        assert.deepStrictEqual(token, Option.some("from-file"));
        assert.deepStrictEqual(other, Option.some("from-shell"));
      }),
  );

  it.live(
    "reads a blank variable as unset, except a blank USINE_GITHUB_TOKEN from the environment or .env",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const environment = ConfigProvider.fromEnv({
          env: { USINE_GITHUB_TOKEN: "", USINE_ORIGIN: "", TOKEN_B: "" },
          preserveEmptyStrings: true,
        });
        writeFileSync(join(directory, ".env"), "TOKEN_B=from-file\n");
        const [token, origin, b] = yield* Effect.promise(() =>
          read(directory, ["USINE_GITHUB_TOKEN", "USINE_ORIGIN", "TOKEN_B"], environment),
        );
        assert.deepStrictEqual(token, Option.some(""));
        assert.deepStrictEqual(origin, Option.none());
        // A blank variable of the environment leaves it to .env, as before.
        assert.deepStrictEqual(b, Option.some("from-file"));

        const other = instanceFolder();
        writeFileSync(join(other, ".env"), "USINE_GITHUB_TOKEN=\nUSINE_ORIGIN=\n");
        const empty = ConfigProvider.fromEnv({ env: {}, preserveEmptyStrings: true });
        const fromFile = yield* Effect.promise(() =>
          read(other, ["USINE_GITHUB_TOKEN", "USINE_ORIGIN"], empty),
        );
        assert.deepStrictEqual(fromFile, [Option.some(""), Option.none()]);
      }),
  );

  it.live("refuses a blank USINE_GITHUB_TOKEN instead of reading the gh login", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const environment = ConfigProvider.fromEnv({
        env: { USINE_GITHUB_TOKEN: "" },
        preserveEmptyStrings: true,
      });
      const provider = yield* instanceEnvironment(directory, environment).pipe(
        Effect.provide(NodeServices.layer),
      );
      // gh never runs: this spawner dies if it's asked to.
      const error = yield* PersonalToken.use((token) => token.read).pipe(
        Effect.provide(
          personalTokenLayer.pipe(
            Layer.provide(Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({})),
          ),
        ),
        Effect.provideService(ConfigProvider.ConfigProvider, provider),
        Effect.flip,
      );
      assert.strictEqual(error.reason, "empty");
      assert.strictEqual(
        error.message,
        "USINE_GITHUB_TOKEN is empty. Set it to a GitHub token, or remove it to use your gh login.",
      );
    }),
  );

  it.live("reads the environment alone without .env, and refuses a .env it can't read", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const [b] = yield* Effect.promise(() => read(directory, ["TOKEN_B"]));
      assert.deepStrictEqual(b, Option.some("from-shell"));

      mkdirSync(join(directory, ".env"));
      const error = yield* instanceEnvironment(directory, shell).pipe(
        Effect.flip,
        Effect.provide(NodeServices.layer),
      );
      assert.strictEqual(error._tag, "EnvironmentFileError");
      assert.strictEqual(error.path, join(directory, ".env"));
    }),
  );
});
