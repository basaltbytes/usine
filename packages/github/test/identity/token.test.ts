// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import {
  ConfigProvider,
  Effect,
  Fiber,
  Layer,
  Option,
  PlatformError,
  Redacted,
  Sink,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { PersonalToken, personalTokenLayer } from "../../src/identity/token.ts";

const encoder = new TextEncoder();

/** What the fake `gh` does: exit with this output, not exist, or never exit. */
type GhResult =
  | { readonly stdout: string; readonly stderr: string; readonly exitCode: number }
  | "missing"
  | "hangs";

/** Reads the token with `env` as the environment and `result` as every run of `gh`. */
const withToken = (env: Record<string, string>, result: GhResult) => {
  const runs: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected pipeline");
      runs.push([command.command, ...command.args].map(String));
      if (result === "missing")
        return yield* PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: command.command,
        });
      const output = result === "hangs" ? { stdout: "", stderr: "", exitCode: 0 } : result;
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        exitCode:
          result === "hangs"
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(output.exitCode)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(encoder.encode(output.stdout)),
        stderr: Stream.make(encoder.encode(output.stderr)),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const layer = personalTokenLayer.pipe(
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(spawner)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );
  return { runs, provide: Effect.provide(layer) };
};

const failure = (env: Record<string, string>, result: GhResult) => {
  const { provide } = withToken(env, result);
  return PersonalToken.use((token) => token.read).pipe(Effect.flip, provide);
};

describe("personal token", () => {
  it.effect("reads USINE_GITHUB_TOKEN without running gh when it's set", () =>
    Effect.gen(function* () {
      const { runs, provide } = withToken({ USINE_GITHUB_TOKEN: " ghp_environment\n" }, "missing");
      const token = yield* Effect.gen(function* () {
        const token = yield* PersonalToken;
        assert.strictEqual(token.source, "environment");
        return yield* token.read;
      }).pipe(provide);
      assert.strictEqual(Redacted.value(token), "ghp_environment");
      assert.deepStrictEqual(runs, []);
    }),
  );

  it.effect("runs gh auth token for github.com on every read when the variable isn't set", () =>
    Effect.gen(function* () {
      const { runs, provide } = withToken({}, { stdout: "gho_fromgh\n", stderr: "", exitCode: 0 });
      const tokens = yield* Effect.gen(function* () {
        const token = yield* PersonalToken;
        assert.strictEqual(token.source, "gh");
        return [yield* token.read, yield* token.read];
      }).pipe(provide);
      assert.deepStrictEqual(tokens.map(Redacted.value), ["gho_fromgh", "gho_fromgh"]);
      const command = ["gh", "auth", "token", "--hostname", "github.com"];
      assert.deepStrictEqual(runs, [command, command]);
    }),
  );

  it.effect("knows when gh reads GH_TOKEN or GITHUB_TOKEN instead of its stored login", () =>
    Effect.gen(function* () {
      const variables = yield* Effect.forEach(
        [{}, { GITHUB_TOKEN: "ghp_second" }, { GITHUB_TOKEN: "ghp_second", GH_TOKEN: "ghp_first" }],
        (env) =>
          PersonalToken.use((token) => Effect.succeed(token.ghVariable)).pipe(
            withToken(env, { stdout: "ghp_first\n", stderr: "", exitCode: 0 }).provide,
          ),
      );
      assert.deepStrictEqual(variables, [
        Option.none(),
        Option.some("GITHUB_TOKEN"),
        Option.some("GH_TOKEN"),
      ]);
    }),
  );

  it.effect.each([
    {
      case: "a blank USINE_GITHUB_TOKEN",
      env: { USINE_GITHUB_TOKEN: "   " },
      result: "missing" as const,
      source: "environment",
      reason: "empty",
      message:
        "USINE_GITHUB_TOKEN is empty. Set it to a GitHub token, or remove it to use your gh login.",
    },
    {
      case: "gh missing from the PATH",
      env: {},
      result: "missing" as const,
      source: "gh",
      reason: "gh-missing",
      message:
        "gh isn't installed or isn't on the PATH of the usine process. Install GitHub CLI and run gh auth login, or set USINE_GITHUB_TOKEN in the instance .env file and restart usine.",
    },
    {
      case: "gh signed out",
      env: {},
      result: {
        stdout: "",
        stderr: "no oauth token found for github.com\n",
        exitCode: 1,
      },
      source: "gh",
      reason: "gh-signed-out",
      message: "gh isn't signed in to github.com. Run gh auth login as the user that runs usine.",
    },
    {
      case: "an expired gh token",
      env: {},
      result: {
        stdout: "",
        stderr: "the token for github.com has expired\n",
        exitCode: 1,
      },
      source: "gh",
      reason: "gh-expired",
      message:
        "The gh token for github.com has expired, and gh couldn't refresh it. Run gh auth login.",
    },
    {
      case: "another gh failure",
      env: {},
      result: {
        stdout: "gho_partial",
        stderr: "could not read the keyring\nsecond line\n",
        exitCode: 4,
      },
      source: "gh",
      reason: "gh-failed",
      message: "gh auth token failed with exit code 4: could not read the keyring",
    },
    {
      case: "gh printing no token",
      env: {},
      result: { stdout: "\n", stderr: "", exitCode: 0 },
      source: "gh",
      reason: "gh-failed",
      message: "gh auth token printed no token.",
    },
  ])("explains $case without gh's output", ({ env, result, source, reason, message }) =>
    Effect.gen(function* () {
      const error = yield* failure(env, result);
      assert.strictEqual(error._tag, "GitHubTokenUnavailableError");
      assert.strictEqual(error.source, source);
      assert.strictEqual(error.reason, reason);
      assert.strictEqual(error.message, message);
      assert.notInclude(error.message, "gho_partial");
    }),
  );

  it.effect("stops waiting for gh after 10 seconds", () =>
    Effect.gen(function* () {
      const fiber = yield* failure({}, "hangs").pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const error = yield* Fiber.join(fiber);
      assert.strictEqual(error.reason, "gh-failed");
      assert.strictEqual(error.message, "gh auth token didn't finish within 10 seconds.");
    }),
  );
});
