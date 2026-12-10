import type { ConfigFileError } from "@usine/config/file";
import type { RunEngineError } from "@usine/engine/engine";
import type { ExpressionError } from "@usine/expression/expression-engine";
import { failureLogFields } from "@usine/github/failure";
import type { GitHubError } from "@usine/github/identity";
import type { GitHubItemNotFoundError } from "@usine/github/polling";
import type { PluginError } from "@usine/plugin";
import { DateTime, Option } from "effect";
import { configFileErrorLogFields } from "./trigger-submission.ts";

/** Recoverable failures that leave a repository eligible for another observation. */
export type RepositoryPollError =
  | ConfigFileError
  | ExpressionError
  | GitHubError
  | GitHubItemNotFoundError
  | PluginError
  | RunEngineError;

/** Returns safe log fields for a failed repository operation. */
export const repositoryFailureLogFields = (error: RepositoryPollError) => {
  if (error._tag === "ConfigFileError") {
    return { errorTag: error._tag, message: error.message, ...configFileErrorLogFields(error) };
  }
  if (error._tag === "ExpressionCheckError" || error._tag === "ExpressionEvaluationError") {
    return { errorTag: error._tag, message: error.message, expression: error.source };
  }
  return failureLogFields(error);
};

/** Returns the latest requested backoff time, or `None` to use the configured interval. */
export const latestPollAt = (
  values: ReadonlyArray<Option.Option<DateTime.Utc>>,
): Option.Option<DateTime.Utc> => {
  const epochs = values.flatMap((value) =>
    Option.match(value, {
      onNone: () => [],
      onSome: (dateTime) => [DateTime.toEpochMillis(dateTime)],
    }),
  );
  return epochs.length === 0 ? Option.none() : DateTime.make(Math.max(...epochs));
};
