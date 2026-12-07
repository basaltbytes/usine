import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import type { LoopPermissions } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { CredentialProvider } from "@usine/executor";
import { GitHubApiError } from "@usine/github/github-app";
import {
  type GitHubError,
  GitHubIdentity,
  RepositoryToken,
  RepositoryUnreachableError,
} from "@usine/github/identity";
import { DateTime, Effect, Layer, Option, Redacted } from "effect";
import { gitHubCredentialLayer } from "../src/credentials.ts";

const repository = RepositoryName.make("acme/demo");

const provider = (repositoryToken: GitHubIdentity["Service"]["repositoryToken"]) =>
  gitHubCredentialLayer.pipe(Layer.provide(Layer.mock(GitHubIdentity)({ repositoryToken })));

describe("GitHub credential provider", () => {
  it.effect("issues each Attempt's token at its Loop's permission level", () =>
    Effect.gen(function* () {
      const requested: Array<LoopPermissions> = [];
      return yield* Effect.gen(function* () {
        const credentials = yield* CredentialProvider;
        const read = yield* credentials.issue(repository, AttemptId.make("review/1"), "read");
        const write = yield* credentials.issue(repository, AttemptId.make("implement/1"), "write");
        assert.deepStrictEqual(requested, ["read", "write"]);
        assert.strictEqual(Redacted.value(read.value), "ghs_read");
        assert.strictEqual(Redacted.value(write.value), "ghs_write");
      }).pipe(
        Effect.provide(
          provider((_repository, permissions) =>
            Effect.sync(() => {
              requested.push(permissions);
              return RepositoryToken.make({
                value: Redacted.make(`ghs_${permissions}`),
                expiresAt: DateTime.makeUnsafe(3600000),
                username: "x-access-token",
              });
            }),
          ),
        ),
      );
    }),
  );
});

describe("GitHub credential provider failures", () => {
  const issue = (failure: GitHubError | RepositoryUnreachableError) =>
    CredentialProvider.use((credentials) =>
      credentials.issue(repository, AttemptId.make("implement/1"), "write"),
    ).pipe(Effect.flip, Effect.provide(provider(() => Effect.fail(failure))));

  it.effect("reports a mint GitHub refuses as refused, with GitHub's reason", () =>
    Effect.gen(function* () {
      const failure = yield* issue(
        GitHubApiError.make({
          operation: "mint-worker-token",
          status: Option.some(422),
          message:
            "GitHub returned HTTP status 422: The permissions requested are not granted to this installation.",
        }),
      );
      assert.strictEqual(failure.reason, "refused");
      assert.strictEqual(
        failure.message,
        'Could not create a worker token for "acme/demo": GitHub returned HTTP status 422: The permissions requested are not granted to this installation.',
      );
    }),
  );

  it.effect("reports a mint GitHub could not answer as unreachable", () =>
    Effect.gen(function* () {
      const failure = yield* issue(
        GitHubApiError.make({
          operation: "mint-worker-token",
          status: Option.none(),
          message: "Could not send the request to GitHub",
        }),
      );
      assert.strictEqual(failure.reason, "unreachable");
      assert.strictEqual(
        failure.message,
        'Could not create a worker token for "acme/demo": Could not send the request to GitHub',
      );
    }),
  );

  it.effect("reports a repository the identity can't use as refused, with its reason", () =>
    Effect.gen(function* () {
      const failure = yield* issue(
        RepositoryUnreachableError.make({
          repository,
          reason: "not-installed",
          message: 'The GitHub App installation has no access to "acme/demo"',
        }),
      );
      assert.strictEqual(failure.reason, "refused");
      assert.strictEqual(
        failure.message,
        'The GitHub App installation has no access to "acme/demo"',
      );
    }),
  );
});
