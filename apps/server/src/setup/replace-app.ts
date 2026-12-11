import type { InstanceDirectory } from "@usine/core/instance";
import { GITHUB_APP_SECRETS_PATH, setAsideLocalSecrets } from "@usine/github/local-secrets";
import { type Brand, Config, Effect, FileSystem, Option, Path, Schema } from "effect";

/** The file that setup writes when App creation starts, relative to the instance directory. */
export const SETUP_MARKER_PATH = ".usine/github-app-setup";

/** The names of the credential files that `setAsideApp` leaves in `.usine`. */
const REPLACED_FILE = /^github-app\.replaced-\d{8}T\d{6}Z\.json$/u;

/** The environment variables that set the App instead of `.usine/github-app.json`. */
const APP_VARIABLES = ["USINE_GITHUB_APP_ID", "USINE_GITHUB_PRIVATE_KEY"] as const;

/** Why setting the App aside changed nothing: `running`, `environment`, `missing`, or `files`. */
const ReplaceAppReason = Schema.Literals(["running", "environment", "missing", "files"]);

/** The App credentials weren't set aside, and the instance folder is unchanged. */
export class ReplaceAppError extends Schema.TaggedError<
  ReplaceAppError,
  Brand.Brand<"@usine/server/setup/replace-app/ReplaceAppError">
>("@usine/server/ReplaceAppError")("ReplaceAppError", {
  reason: ReplaceAppReason,
  /** What to do, for the operator. */
  message: Schema.NonEmptyString,
  /** The App variables that the environment sets, for `environment`. */
  variables: Schema.Array(Schema.String).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
}) {}

/** Returns the App variables that the environment or `.env` sets. */
const appVariables = Effect.gen(function* () {
  const values = yield* Effect.forEach(APP_VARIABLES, (name) =>
    Config.option(Config.String(name)).pipe(
      Effect.map((value) => (Option.isSome(value) ? [name] : [])),
      // The environment and a parsed .env don't fail to load.
      Effect.orDie,
    ),
  );
  return values.flat();
});

/**
 * Moves `.usine/github-app.json` of `directory` to `.usine/github-app.replaced-<UTC time>.json`
 * with mode 0600, and removes the App creation marker, so that setup offers to create another
 * App. Returns the new path, or `None` without changing anything when the file doesn't exist.
 * Fails with `environment` when `USINE_GITHUB_APP_ID` or `USINE_GITHUB_PRIVATE_KEY` is set,
 * because they would override the credentials of the new App.
 */
export const setAsideApp = Effect.fn("Setup.setAsideApp")(function* (directory: InstanceDirectory) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory });
  const variables = yield* appVariables;
  if (variables.length > 0) {
    yield* Effect.logInfo("Kept the GitHub App: the environment sets it", { variables });
    return yield* ReplaceAppError.make({
      reason: "environment",
      variables,
      message:
        variables.length === 1
          ? `${variables.join(" and ")} sets this instance's App. Unset it to create another App.`
          : `${variables.join(" and ")} set this instance's App. Unset them to create another App.`,
    });
  }
  const moved = yield* setAsideLocalSecrets(directory).pipe(
    Effect.mapError(({ message }) => ReplaceAppError.make({ reason: "files", message })),
  );
  if (Option.isNone(moved)) return moved;
  const marker = path.join(directory, SETUP_MARKER_PATH);
  // Setup shows the create form either way; with the marker, it shows the restore form first.
  yield* fs.remove(marker, { force: true }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not remove the GitHub App setup marker", {
        path: marker,
        reason: error.message,
      }),
    ),
    Effect.ignore,
  );
  yield* Effect.logInfo("GitHub App credentials set aside for a new App", {
    path: moved.value,
  });
  return moved;
});

/** Returns whether `.usine` of `directory` has the credentials of an App that was set aside. */
export const hasReplacedApp = Effect.fn("Setup.hasReplacedApp")(function* (
  directory: InstanceDirectory,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.dirname(path.join(directory, GITHUB_APP_SECRETS_PATH));
  return yield* fs.readDirectory(folder).pipe(
    Effect.map((names) => names.some((name) => REPLACED_FILE.test(name))),
    Effect.tapError((error) =>
      Effect.logDebug("Could not list the instance's .usine folder", {
        path: folder,
        reason: error.message,
      }),
    ),
    Effect.orElseSucceed(() => false),
  );
});
