import { Config, Context, Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  GitHubTokenUnavailableError,
  type TokenSource,
  type TokenUnavailableReason,
} from "../error.ts";

/** The longest that a read waits for `gh auth token`. */
const GH_TIMEOUT = "10 seconds";
/** The longest part of gh's error output that a message quotes, in characters. */
const GH_ERROR_EXCERPT = 200;

/** A variable that gh reads instead of its stored login, in this order of precedence. */
export const GhTokenVariable = Schema.Literals(["GH_TOKEN", "GITHUB_TOKEN"]);
export type GhTokenVariable = typeof GhTokenVariable.Type;

/** The operator's GitHub token, for a personal identity. */
export class PersonalToken extends Context.Service<
  PersonalToken,
  {
    readonly source: TokenSource;
    /** With `gh`, the variable that gh prints instead of its stored login, when one is set. */
    readonly ghVariable: Option.Option<GhTokenVariable>;
    /**
     * Reads the current token: the variable's value, or `gh auth token` run again. Errors never
     * contain the token or gh's standard output.
     */
    readonly read: Effect.Effect<Redacted.Redacted<string>, GitHubTokenUnavailableError>;
  }
>()("@usine/github/identity/token/PersonalToken") {}

const unavailable = (source: TokenSource, reason: TokenUnavailableReason, message: string) =>
  GitHubTokenUnavailableError.make({ source, reason, message });

const ghUnavailable = (reason: TokenUnavailableReason, message: string) =>
  unavailable("gh", reason, message);

/** Returns the token in gh's output, or why gh gave none. Never quotes the standard output. */
const ghToken = (output: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}): Effect.Effect<Redacted.Redacted<string>, GitHubTokenUnavailableError> => {
  if (output.exitCode === 0) {
    const token = output.stdout.trim();
    return token === ""
      ? Effect.fail(ghUnavailable("gh-failed", "gh auth token printed no token."))
      : Effect.succeed(Redacted.make(token));
  }
  if (/no oauth token found/iu.test(output.stderr))
    return Effect.fail(
      ghUnavailable(
        "gh-signed-out",
        "gh isn't signed in to github.com. Run gh auth login as the user that runs usine.",
      ),
    );
  if (/has expired/iu.test(output.stderr))
    return Effect.fail(
      ghUnavailable(
        "gh-expired",
        "The gh token for github.com has expired, and gh couldn't refresh it. Run gh auth login.",
      ),
    );
  const [line = ""] = output.stderr.trim().split("\n");
  const excerpt = line.trim().slice(0, GH_ERROR_EXCERPT);
  return Effect.fail(
    ghUnavailable(
      "gh-failed",
      excerpt === ""
        ? `gh auth token failed with exit code ${output.exitCode}.`
        : `gh auth token failed with exit code ${output.exitCode}: ${excerpt}`,
    ),
  );
};

/**
 * Provides the operator's token from `USINE_GITHUB_TOKEN` when it's set, otherwise from
 * `gh auth token --hostname github.com`, which runs with the server's environment on every read.
 * The variable is read once, when the layer builds; gh refreshes an expiring token itself.
 */
export const personalTokenLayer: Layer.Layer<
  PersonalToken,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(
  PersonalToken,
  Effect.gen(function* () {
    // A process environment always loads, so a failure here is a defect.
    const variable = yield* Config.option(Config.Redacted("USINE_GITHUB_TOKEN")).pipe(Effect.orDie);
    if (Option.isSome(variable)) {
      const token = Redacted.value(variable.value).trim();
      yield* Effect.logInfo("Reading the personal GitHub token from USINE_GITHUB_TOKEN");
      return PersonalToken.of({
        source: "environment",
        ghVariable: Option.none(),
        read:
          token === ""
            ? Effect.fail(
                unavailable(
                  "environment",
                  "empty",
                  "USINE_GITHUB_TOKEN is empty. Set it to a GitHub token, or remove it to use your gh login.",
                ),
              )
            : Effect.succeed(Redacted.make(token)),
      });
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const run = Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("gh", ["auth", "token", "--hostname", "github.com"], {
            detached: false,
            forceKillAfter: "2 seconds",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { stdout, stderr, exitCode };
      }),
    ).pipe(
      Effect.catchTag("PlatformError", (error) =>
        Effect.fail(
          error.reason._tag === "NotFound"
            ? ghUnavailable(
                "gh-missing",
                "gh isn't installed or isn't on the PATH of the usine process. Install GitHub CLI and run gh auth login, or set USINE_GITHUB_TOKEN in the instance .env file and restart usine.",
              )
            : ghUnavailable("gh-failed", `gh auth token couldn't run: ${error.message}`),
        ),
      ),
      Effect.timeoutOrElse({
        duration: GH_TIMEOUT,
        orElse: () =>
          Effect.fail(ghUnavailable("gh-failed", "gh auth token didn't finish within 10 seconds.")),
      }),
      Effect.flatMap(ghToken),
      Effect.tapError((error) =>
        Effect.logWarning("Could not read the personal GitHub token from gh", {
          reason: error.reason,
          message: error.message,
        }),
      ),
      Effect.withSpan("PersonalToken.read", { attributes: { source: "gh" } }),
    );
    // gh prints the first of these variables that the server's environment sets, if any.
    const set = yield* Effect.forEach(GhTokenVariable.literals, (name) =>
      Config.option(Config.Redacted(name)).pipe(
        Effect.orDie,
        Effect.map((value) => (Option.isSome(value) ? Option.some(name) : Option.none())),
      ),
    );
    const ghVariable = Option.firstSomeOf(set);
    yield* Option.match(ghVariable, {
      onNone: () => Effect.logInfo("Reading the personal GitHub token from gh"),
      onSome: (name) =>
        Effect.logInfo(`Reading the personal GitHub token from gh, which uses ${name}`, {
          variable: name,
        }),
    });
    return PersonalToken.of({ source: "gh", ghVariable, read: run });
  }),
);
