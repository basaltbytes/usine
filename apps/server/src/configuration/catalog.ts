import type { RepositoryName } from "@usine/core/repository";
import { GitHubIdentity } from "@usine/github/identity";
import { GitHubPolling } from "@usine/github/polling";
import { OperatorHttpError } from "@usine/orchestrator/operator/http";
import { Effect, Option } from "effect";

const unavailable = () =>
  OperatorHttpError.make({
    error: "BackendUnavailableError",
    message: "GitHub configuration choices are unavailable. Check the GitHub credentials.",
  });

export const configurationRepositories = Effect.fn("Http.configurationRepositories")(function* () {
  const identity = yield* Effect.serviceOption(GitHubIdentity);
  if (Option.isNone(identity)) {
    yield* Effect.logInfo("Repository lookup unavailable in setup mode");
    return yield* unavailable();
  }
  // The UI removes registered repositories using the current configuration query.
  return yield* identity.value.repositories.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Repository lookup failed", { errorTag: error._tag }),
    ),
    Effect.mapError(() => unavailable()),
  );
});

export const configurationLabels = Effect.fn("Http.configurationLabels")(function* (
  repository: RepositoryName,
) {
  yield* Effect.annotateCurrentSpan({ repository });
  const polling = yield* Effect.serviceOption(GitHubPolling);
  if (Option.isNone(polling)) {
    yield* Effect.logInfo("Repository label lookup unavailable in setup mode", { repository });
    return yield* unavailable();
  }
  const result = yield* polling.value.labels(repository, Option.none()).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Repository label lookup failed", { repository, errorTag: error._tag }),
    ),
    Effect.mapError(() => unavailable()),
  );
  if (!("labels" in result)) {
    yield* Effect.logWarning("GitHub returned no label catalog for an unconditional request", {
      repository,
    });
    return yield* unavailable();
  }
  yield* Effect.logDebug("Loaded repository label choices", {
    repository,
    count: result.labels.length,
  });
  return result.labels;
});
