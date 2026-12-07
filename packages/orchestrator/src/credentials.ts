import type { RepositoryName } from "@usine/core/repository";
import { CredentialProvider, CredentialUnavailableError, WorkerCredential } from "@usine/executor";
import { type GitHubError, GitHubIdentity, isRefusal } from "@usine/github/identity";
import { Effect, Layer } from "effect";

/** Returns the credential error for `cause`: `refused` if GitHub refused, else `unreachable`. */
const unavailableFor = (repository: RepositoryName) => (cause: GitHubError) =>
  CredentialUnavailableError.make({
    repository,
    reason: isRefusal(cause) ? "refused" : "unreachable",
    message: `Could not create a worker token for "${repository}": ${cause.message}`,
    cause,
  });

/**
 * Issues each Attempt a renewable token for its repository from the GitHub identity: with the App,
 * a token for that repository alone at the Loop's permission level (ADR 0011). Fails with a
 * `refused` credential error if the identity can't use the repository, if GitHub refuses, or if the
 * identity is a personal identity, whose token no Attempt gets; and with `unreachable` on an outage
 * or a rate limit.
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
            const writer = yield* identity.writer.pipe(Effect.mapError(unavailableFor(repository)));
            if (writer._tag === "PersonalWriter") {
              yield* Effect.logWarning(
                "Issued no worker token: Attempts don't get the token of a personal identity",
                { repository, attemptId, login: writer.account.login },
              );
              return yield* CredentialUnavailableError.make({
                repository,
                reason: "refused",
                message: `No worker token for "${repository}": Attempts don't run with a personal identity yet.`,
                cause: new Error("personal identity"),
              });
            }
            const token = yield* identity.repositoryToken(repository, permissions).pipe(
              Effect.mapError((cause) =>
                cause._tag === "RepositoryUnreachableError"
                  ? CredentialUnavailableError.make({
                      repository,
                      reason: "refused",
                      message: cause.message,
                      cause,
                    })
                  : unavailableFor(repository)(cause),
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
