import type { InstanceDirectory } from "@usine/core/instance";
import { GITHUB_APP_SECRETS_PATH } from "@usine/github/local-secrets";
import { Console, Effect, Option, Path } from "effect";
import { probeInstance } from "./instance/state.ts";
import { ReplaceAppError, setAsideApp } from "./setup/replace-app.ts";

/**
 * Moves the GitHub App credentials of the instance in `directory` to a backup file in `.usine`,
 * so that the next `usine up` opens setup on the choice between a new App and a personal
 * identity. Fails while `usine up` runs in `directory`, or without a credential file.
 */
export const replaceGitHubApp = Effect.fn("Cli.replaceGitHubApp")(function* (
  directory: InstanceDirectory,
) {
  const path = yield* Path.Path;
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory });
  const state = yield* probeInstance(directory);
  if (state._tag !== "Stopped") {
    yield* Effect.logInfo("Kept the GitHub App: usine runs in the instance folder", {
      state: state._tag,
    });
    return yield* ReplaceAppError.make({
      reason: "running",
      message: `usine is running in ${directory}. Stop it with usine stop, then run usine replace-github-app again.`,
    });
  }
  const moved = yield* setAsideApp(directory);
  if (Option.isNone(moved))
    return yield* ReplaceAppError.make({
      reason: "missing",
      message: `No GitHub App credentials in ${path.join(directory, GITHUB_APP_SECRETS_PATH)}.`,
    });
  yield* Console.log(
    `Moved the GitHub App credentials to ${moved.value}. Run usine up and create the new App in setup.`,
  );
});
