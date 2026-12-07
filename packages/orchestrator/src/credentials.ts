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
 * a token for that repository alone at the Loop's permission level (ADR 0011); with a personal
 * identity, the operator's own token, and only to an Attempt on a local Worker, so the token never
 * leaves the machine. The executor wipes its copy when the Attempt ends, which doesn't revoke the
 * operator's token: it stays valid. Fails with a `refused` credential error if the identity can't use the
 * repository, if GitHub refuses, or if a personal identity's Attempt runs on another Worker kind;
 * and with `unreachable` on an outage or a rate limit.
 */
export const gitHubCredentialLayer: Layer.Layer<CredentialProvider, never, GitHubIdentity> =
  Layer.effect(
    CredentialProvider,
    Effect.gen(function* () {
      const identity = yield* GitHubIdentity;
      return CredentialProvider.of({
        issue: Effect.fn("GitHubCredentialProvider.issue")(
          function* (repository, attemptId, permissions, worker) {
            const fields = { repository, attemptId, permissions, worker: worker.name };
            yield* Effect.annotateCurrentSpan({ ...fields, kind: worker.kind });
            if (identity.kind === "personal" && worker.kind !== "local") {
              yield* Effect.logWarning(
                "Issued no worker token: a personal identity's token goes only to Attempts on local Workers",
                { ...fields, kind: worker.kind },
              );
              return yield* CredentialUnavailableError.make({
                repository,
                reason: "refused",
                message: `No worker token for "${repository}": a personal identity gives its GitHub token only to Attempts on local workers, and worker ${worker.name} is ${worker.kind}.`,
                cause: new Error("personal identity on a worker that isn't local"),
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
              ...fields,
              identity: identity.kind,
            });
            // `RepositoryToken` holds its own copy of the token, never the identity's cached
            // `Redacted`, so wiping this credential when the Attempt ends leaves the identity's
            // token readable. Wiping revokes nothing on GitHub: a personal identity's token, the
            // operator's own, stays valid after the Attempt ends.
            return WorkerCredential.make({
              value: token.value,
              expiresAt: token.expiresAt,
              username: token.username,
            });
          },
        ),
      });
    }),
  );
