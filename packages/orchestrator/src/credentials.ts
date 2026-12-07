import { CredentialProvider, CredentialUnavailableError, WorkerCredential } from "@usine/executor";
import { GitHubIdentity, isRefusal } from "@usine/github/identity";
import { Effect, Layer } from "effect";

/**
 * Issues each Attempt a renewable token for its repository from the GitHub identity: with the App,
 * a token for that repository alone at the Loop's permission level (ADR 0011). Fails with a
 * `refused` credential error if the identity can't use the repository or GitHub refuses, or
 * `unreachable` on an outage or rate limit.
 */
export const gitHubCredentialLayer: Layer.Layer<CredentialProvider, never, GitHubIdentity> =
  Layer.effect(
    CredentialProvider,
    Effect.gen(function* () {
      const identity = yield* GitHubIdentity;
      return CredentialProvider.of({
        issue: Effect.fn("GitHubCredentialProvider.issue")(
          function* (repository, attemptId, permissions) {
            yield* Effect.annotateCurrentSpan({ repository, attemptId, permissions });
            const token = yield* identity.repositoryToken(repository, permissions).pipe(
              Effect.mapError((cause) =>
                cause._tag === "RepositoryUnreachableError"
                  ? CredentialUnavailableError.make({
                      repository,
                      reason: "refused",
                      message: cause.message,
                      cause,
                    })
                  : CredentialUnavailableError.make({
                      repository,
                      reason: isRefusal(cause) ? "refused" : "unreachable",
                      message: `Could not create a worker token for "${repository}": ${cause.message}`,
                      cause,
                    }),
              ),
            );
            yield* Effect.logInfo("Issued a worker token for the repository", {
              repository,
              attemptId,
              permissions,
            });
            return WorkerCredential.make({ value: token.value, expiresAt: token.expiresAt });
          },
        ),
      });
    }),
  );
