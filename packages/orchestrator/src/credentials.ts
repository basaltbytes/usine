import { repositoryContext } from "@usine/config/payload-slices";
import type { RepositoryName } from "@usine/core/repository";
import { CodeHost, CredentialUnavailableError, WorkerCredential } from "@usine/executor";
import { type GitHubError, GitHubIdentity, isRefusal } from "@usine/github/identity";
import { Effect, Layer } from "effect";
import { GitHubAccess, unreachableMessage } from "./github-access/github-access.ts";

const gitHubWebUrl = (repository: RepositoryName) => `https://github.com/${repository}`;

const gitHubUrls = {
  webUrl: gitHubWebUrl,
  cloneUrl: (repository: RepositoryName) => `${gitHubWebUrl(repository)}.git`,
};

export const configurationCodeHost = Layer.succeed(CodeHost)({
  ...gitHubUrls,
  credential: (repository) =>
    Effect.fail(
      CredentialUnavailableError.make({
        repository,
        reason: "refused",
        message: "Configuration tools cannot issue worker credentials",
        cause: new Error("Read-only configuration"),
      }),
    ),
});

export const repositoryWebUrl = (repository: RepositoryName) =>
  CodeHost.useSync((host) => host.webUrl(repository));

/** Returns the repository variable for a loop expression. */
export const workContext = (repository: { readonly name: RepositoryName }) =>
  repositoryWebUrl(repository.name).pipe(Effect.map((url) => repositoryContext(repository, url)));

/** Returns the credential error for `cause`: `refused` if GitHub refused, else `unreachable`. */
const unavailableFor = (repository: RepositoryName, cause: GitHubError) =>
  CredentialUnavailableError.make({
    repository,
    reason: isRefusal(cause) ? "refused" : "unreachable",
    message: `Could not create a worker token for "${repository}": ${cause.message}`,
    cause,
  });

/**
 * Issues each Attempt a renewable token for its repository from the GitHub identity: with the App,
 * a token for that repository alone at the Loop's permission level; with a personal
 * identity, the operator's own token, and only to an Attempt on a local Worker, so the token never
 * leaves the machine. The executor wipes its copy when the Attempt ends, which doesn't revoke the
 * operator's token: it stays valid. Fails with a `refused` credential error if the identity can't use the
 * repository, if GitHub refuses, or if a personal identity's Attempt runs on another Worker kind;
 * and with `unreachable` on an outage or a rate limit. For a repository that the identity can't
 * use, the error's message is the GitHub access problem that names it, if `GitHubAccess` runs and
 * finds one.
 */
export const gitHubCodeHostLayer: Layer.Layer<CodeHost, never, GitHubIdentity> = Layer.effect(
  CodeHost,
  Effect.gen(function* () {
    const identity = yield* GitHubIdentity;
    // Only an App identity has the access monitor.
    const access = yield* Effect.serviceOption(GitHubAccess);
    return CodeHost.of({
      ...gitHubUrls,
      credential: Effect.fn("GitHubCodeHost.credential")(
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
            Effect.catch((cause) =>
              cause._tag === "RepositoryUnreachableError"
                ? Effect.flatMap(unreachableMessage(access, cause), (message) =>
                    Effect.fail(
                      CredentialUnavailableError.make({
                        repository,
                        reason: "refused",
                        message,
                        cause,
                      }),
                    ),
                  )
                : Effect.fail(unavailableFor(repository, cause)),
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
