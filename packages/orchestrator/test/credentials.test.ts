import { assert, describe, it } from "@effect/vitest";
import { GitHubUserId } from "@usine/core/access";
import { AttemptId } from "@usine/core/attempt";
import type { LoopPermissions } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { CredentialProvider } from "@usine/executor";
import { AppSlug, GitHubApiError } from "@usine/github/github-app";
import {
  AppWriter,
  type GitHubError,
  GitHubIdentity,
  PersonalWriter,
  RepositoryToken,
  RepositoryUnreachableError,
} from "@usine/github/identity";
import { DateTime, Effect, Layer, Option, Redacted } from "effect";
import { gitHubCredentialLayer } from "../src/credentials.ts";
import { testBotAccount } from "./support/github-app.ts";

const repository = RepositoryName.make("acme/demo");

const appWriter = AppWriter.make({ slug: AppSlug.make("usine-test"), account: testBotAccount });

const provider = (
  repositoryToken: GitHubIdentity["Service"]["repositoryToken"],
  writer: GitHubIdentity["Service"]["writer"] = Effect.succeed(appWriter),
) =>
  gitHubCredentialLayer.pipe(
    Layer.provide(Layer.mock(GitHubIdentity)({ repositoryToken, writer })),
  );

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

  it.effect("refuses an Attempt the token of a personal identity", () =>
    Effect.gen(function* () {
      const requested: Array<RepositoryName> = [];
      const failure = yield* CredentialProvider.use((credentials) =>
        credentials.issue(repository, AttemptId.make("implement/1"), "write"),
      ).pipe(
        Effect.flip,
        Effect.provide(
          provider(
            (requestedRepository) =>
              Effect.sync(() => {
                requested.push(requestedRepository);
                return RepositoryToken.make({
                  value: Redacted.make("gho_operator"),
                  expiresAt: DateTime.makeUnsafe(900_000),
                  username: "octocat",
                });
              }),
            Effect.succeed(
              PersonalWriter.make({
                account: { login: OperatorLogin.make("octocat"), id: GitHubUserId.make(583231) },
              }),
            ),
          ),
        ),
      );
      assert.strictEqual(failure.reason, "refused");
      assert.strictEqual(
        failure.message,
        `No worker token for "acme/demo": Attempts don't run with a personal identity yet.`,
      );
      assert.deepStrictEqual(requested, []);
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
