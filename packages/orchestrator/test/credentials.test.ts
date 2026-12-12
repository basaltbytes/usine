import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import type { LoopPermissions } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { WorkerName, type WorkerKind } from "@usine/core/worker";
import { CodeHost, type CredentialWorker } from "@usine/executor";
import { GitHubApiError } from "@usine/github/github-app";
import {
  type GitHubError,
  GitHubIdentity,
  RepositoryToken,
  RepositoryUnreachableError,
} from "@usine/github/identity";
import { DateTime, Effect, Layer, Option, Redacted } from "effect";
import { gitHubCodeHostLayer } from "../src/credentials.ts";
import { accessProblemText } from "../src/github-access/explanation.ts";
import { PERSONAL_TOKEN, testPersonalIdentity } from "./support/github-app.ts";
import {
  accessReport,
  fixedGitHubAccess,
  inspectedGitHubAccess,
  ownedByOtherAccount,
  ownedByOtherAccountWithSibling,
} from "./support/github-access.ts";

const repository = RepositoryName.make("acme/demo");
const local: CredentialWorker = { name: WorkerName.make("local"), kind: "local" };

const provider = (repositoryToken: GitHubIdentity["Service"]["repositoryToken"]) =>
  gitHubCodeHostLayer.pipe(
    Layer.provide(Layer.mock(GitHubIdentity)({ kind: "app", repositoryToken })),
  );

describe("GitHub credential provider", () => {
  it.effect("issues each Attempt's token at its Loop's permission level", () =>
    Effect.gen(function* () {
      const requested: Array<LoopPermissions> = [];
      return yield* Effect.gen(function* () {
        const credentials = yield* CodeHost;
        const read = yield* credentials.credential(
          repository,
          AttemptId.make("review/1"),
          "read",
          local,
        );
        const write = yield* credentials.credential(
          repository,
          AttemptId.make("implement/1"),
          "write",
          {
            name: WorkerName.make("eu-one"),
            kind: "ssh",
          },
        );
        assert.deepStrictEqual(requested, ["read", "write"]);
        assert.strictEqual(Redacted.value(read.value), "ghs_read");
        assert.strictEqual(Redacted.value(write.value), "ghs_write");
        assert.strictEqual(write.username, "x-access-token");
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

describe("GitHub credential provider with a personal identity", () => {
  it.effect(
    "gives an Attempt on a local Worker the operator's token, with the operator's login as user name",
    () => {
      const personal = testPersonalIdentity();
      return Effect.gen(function* () {
        const credentials = yield* CodeHost;
        const credential = yield* credentials.credential(
          repository,
          AttemptId.make("implement/1"),
          "write",
          local,
        );
        assert.strictEqual(Redacted.value(credential.value), PERSONAL_TOKEN);
        assert.strictEqual(credential.username, "octocat");
      }).pipe(Effect.provide(gitHubCodeHostLayer.pipe(Layer.provide(personal.layer))));
    },
  );

  it.effect(
    "keeps the identity's token when the executor wipes an Attempt's credential, for the next Attempt and for usine's requests",
    () => {
      const personal = testPersonalIdentity();
      return Effect.gen(function* () {
        const credentials = yield* CodeHost;
        const identity = yield* GitHubIdentity;
        const first = yield* credentials.credential(
          repository,
          AttemptId.make("implement/1"),
          "write",
          local,
        );
        // The executor wipes each issued credential when its Attempt's scope closes.
        Redacted.wipeUnsafe(first.value);
        assert.throws(() => Redacted.value(first.value));
        const next = yield* identity.repositoryToken(repository, "write");
        assert.strictEqual(Redacted.value(next.value), PERSONAL_TOKEN);
        const second = yield* credentials.credential(
          repository,
          AttemptId.make("implement/2"),
          "write",
          local,
        );
        assert.strictEqual(Redacted.value(second.value), PERSONAL_TOKEN);
        assert.strictEqual(Redacted.value((yield* identity.token).value), PERSONAL_TOKEN);
      }).pipe(Effect.provide(gitHubCodeHostLayer.pipe(Layer.provideMerge(personal.layer))));
    },
  );

  it.effect.each(["ssh", "cloudflare", "exe.dev"] satisfies ReadonlyArray<WorkerKind>)(
    "refuses the operator's token to an Attempt on a %s Worker",
    (kind) => {
      const personal = testPersonalIdentity();
      return Effect.gen(function* () {
        const failure = yield* CodeHost.use((credentials) =>
          credentials.credential(repository, AttemptId.make("implement/1"), "write", {
            name: WorkerName.make("remote"),
            kind,
          }),
        ).pipe(Effect.flip);
        assert.strictEqual(failure.reason, "refused");
        assert.strictEqual(
          failure.message,
          `No worker token for "acme/demo": a personal identity gives its GitHub token only to Attempts on local workers, and worker remote is ${kind}.`,
        );
        // Building the identity read the account; the refusal read no repository.
        assert.deepStrictEqual(personal.requests, ["/user"]);
      }).pipe(Effect.provide(gitHubCodeHostLayer.pipe(Layer.provide(personal.layer))));
    },
  );
});

describe("GitHub credential provider failures", () => {
  const issue = (
    failure: GitHubError | RepositoryUnreachableError,
    access: Layer.Layer<never> = Layer.empty,
  ) =>
    CodeHost.use((credentials) =>
      credentials.credential(repository, AttemptId.make("implement/1"), "write", local),
    ).pipe(
      Effect.flip,
      Effect.provide(provider(() => Effect.fail(failure)).pipe(Layer.provide(access))),
    );
  const notInstalled = RepositoryUnreachableError.make({
    repository,
    reason: "not-installed",
    message: 'The GitHub App installation has no access to "acme/demo"',
  });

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
      const failure = yield* issue(notInstalled);
      assert.strictEqual(failure.reason, "refused");
      assert.strictEqual(
        failure.message,
        'The GitHub App installation has no access to "acme/demo"',
      );
    }),
  );

  it.effect(
    "explains a repository that the App can't use with the access problem that names it",
    () =>
      Effect.gen(function* () {
        const problem = ownedByOtherAccount(repository);
        const failure = yield* issue(
          notInstalled,
          fixedGitHubAccess(Option.some(accessReport([problem]))),
        );
        assert.strictEqual(failure.reason, "refused");
        assert.strictEqual(failure.message, accessProblemText(problem));
        assert.include(
          failure.message,
          "GitHub App can't be installed on acme. andril-huco owns the App, and acme owns acme/demo.",
        );
      }),
  );

  it.effect("names no other repository of the access problem in the message", () =>
    Effect.gen(function* () {
      const failure = yield* issue(
        notInstalled,
        inspectedGitHubAccess([ownedByOtherAccountWithSibling(repository)]),
      );
      assert.strictEqual(failure.message, accessProblemText(ownedByOtherAccount(repository)));
      assert.notInclude(failure.message, "acme/demo-roadmap");
    }),
  );

  it.effect("keeps the identity's reason when no access problem names the repository", () =>
    Effect.gen(function* () {
      const failure = yield* issue(
        notInstalled,
        fixedGitHubAccess(
          Option.some(accessReport([ownedByOtherAccount(RepositoryName.make("acme/other"))])),
        ),
      );
      assert.strictEqual(
        failure.message,
        'The GitHub App installation has no access to "acme/demo"',
      );
    }),
  );
});
