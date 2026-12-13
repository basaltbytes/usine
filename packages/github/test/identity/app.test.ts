import { assert, describe, it } from "@effect/vitest";
import type { LoopPermissions } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { WriterAccount, BotLogin, WriterAccountId } from "@usine/core/worker";
import { DateTime, Effect, Layer, Option, Redacted } from "effect";
import { CoveredProject, ProjectNotInstalledError } from "../../src/access.ts";
import { GitHubApiError } from "../../src/error.ts";
import { GitHubApp } from "../../src/github-app.ts";
import { appIdentityLayer } from "../../src/identity/app.ts";
import { GitHubIdentity } from "../../src/identity/identity.ts";
import {
  AppSlug,
  Installation,
  InstallationId,
  InstallationToken,
  InstallationWide,
  RepositoryId,
  SingleRepository,
} from "../../src/installation.ts";

const covered = RepositoryName.make("acme/covered");
const added = RepositoryName.make("acme/added");
const account = WriterAccount.make({
  login: BotLogin.make("usine-acme[bot]"),
  id: WriterAccountId.make(7),
});
const installation = (checks: "granted" | "withheld") =>
  Installation.make({
    id: InstallationId.make(77),
    accountLogin: "acme",
    appSlug: AppSlug.make("usine-acme"),
    workflows: "granted",
    statuses: "granted",
    checks,
  });
const projectOf = (repository: RepositoryName, id: number) =>
  CoveredProject.make({
    installationId: InstallationId.make(77),
    repository,
    repositoryId: RepositoryId.make(id),
  });

/** The App identity over an App whose installation covers `installed` at the time of each read. */
const appIdentity = (
  installed: Set<RepositoryName>,
  checks: "granted" | "withheld" = "granted",
) => {
  const coverageReads: Array<ReadonlyArray<RepositoryName>> = [];
  const mints: Array<[RepositoryName, LoopPermissions]> = [];
  const app = Layer.succeed(GitHubApp)({
    installation: Effect.succeed(installation(checks)),
    botAccount: Effect.succeed(account),
    repositories: Effect.succeed([...installed]),
    installationToken: Effect.succeed(
      InstallationToken.make({
        value: Redacted.make("ghs_installation"),
        expiresAt: DateTime.makeUnsafe(3_600_000),
        scope: InstallationWide.make(),
      }),
    ),
    projectAccess: (registry) =>
      Effect.sync(() => {
        coverageReads.push(registry);
        return registry.map((repository, index) =>
          installed.has(repository)
            ? projectOf(repository, index + 1)
            : ProjectNotInstalledError.make({
                repository,
                message: `The GitHub App installation has no access to "${repository}"`,
              }),
        );
      }),
    workerToken: (project, permissions) =>
      Effect.suspend(() => {
        mints.push([project.repository, permissions]);
        if (!installed.has(project.repository))
          return Effect.fail(
            GitHubApiError.make({
              operation: "mint-worker-token",
              status: Option.some(422),
              message:
                "GitHub returned HTTP status 422: There is at least one repository that does not exist or is not accessible to the parent installation.",
            }),
          );
        return Effect.succeed(
          InstallationToken.make({
            value: Redacted.make(`ghs_${permissions}`),
            expiresAt: DateTime.makeUnsafe(3_600_000),
            scope: SingleRepository.make({
              repository: project.repository,
              repositoryId: project.repositoryId,
              permissions,
            }),
          }),
        );
      }),
    installationUrl: Effect.die("unused installation URL"),
    configureWebhook: () => Effect.die("unused webhook configuration"),
    deliveries: () => Effect.die("unused webhook deliveries"),
  });
  return {
    coverageReads,
    mints,
    provide: Effect.provide(appIdentityLayer.pipe(Layer.provide(app))),
  };
};

describe("App identity", () => {
  it.effect("acts as the App's bot with the installation-wide token", () =>
    Effect.gen(function* () {
      const { provide } = appIdentity(new Set([covered]));
      const [kind, token, writer, repositories] = yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        return [
          identity.kind,
          yield* identity.token,
          yield* identity.writer,
          yield* identity.repositories,
        ] as const;
      }).pipe(provide);
      assert.strictEqual(kind, "app");
      assert.strictEqual(Redacted.value(token.value), "ghs_installation");
      assert.strictEqual(writer._tag, "AppWriter");
      if (writer._tag === "AppWriter") {
        assert.strictEqual(writer.slug, "usine-acme");
        assert.strictEqual(writer.account.login, "usine-acme[bot]");
      }
      assert.deepStrictEqual(repositories, [covered]);
    }),
  );

  it.effect.each(["granted", "withheld"] as const)(
    "posts check runs when the installation's checks: write is %s, and owns the App's",
    (checks) =>
      Effect.gen(function* () {
        const { provide } = appIdentity(new Set(), checks);
        const access = yield* GitHubIdentity.use((identity) => identity.checkRuns).pipe(provide);
        assert.strictEqual(access.post, checks);
        assert.deepStrictEqual(access.ownApps, [AppSlug.make("usine-acme")]);
      }),
  );

  it.effect("reports a repository outside the installation as not installed", () =>
    Effect.gen(function* () {
      const { provide } = appIdentity(new Set([covered]));
      const access = yield* GitHubIdentity.use((identity) =>
        identity.repositoryAccess([covered, added]),
      ).pipe(provide);
      assert.deepStrictEqual(
        access.map((result) =>
          result._tag === "ReachableRepository"
            ? [result.repository, result.repositoryId]
            : [result.repository, result.reason, result.message],
        ),
        [
          [covered, 1],
          [added, "not-installed", 'The GitHub App installation has no access to "acme/added"'],
        ],
      );
    }),
  );

  it.effect(
    "mints each Attempt a token for its repository, and reads coverage again once on a miss",
    () =>
      Effect.gen(function* () {
        const installed = new Set([covered]);
        const { coverageReads, mints, provide } = appIdentity(installed);
        const [read, write, missing, later] = yield* Effect.gen(function* () {
          const identity = yield* GitHubIdentity;
          const read = yield* identity.repositoryToken(covered, "read");
          const write = yield* identity.repositoryToken(covered, "write");
          const missing = yield* identity.repositoryToken(added, "write").pipe(Effect.flip);
          installed.add(added);
          const later = yield* identity.repositoryToken(added, "write");
          return [read, write, missing, later] as const;
        }).pipe(provide);
        assert.deepStrictEqual(
          [read, write, later].map((token) => [Redacted.value(token.value), token.username]),
          [
            ["ghs_read", "x-access-token"],
            ["ghs_write", "x-access-token"],
            ["ghs_write", "x-access-token"],
          ],
        );
        assert.strictEqual(missing._tag, "RepositoryUnreachableError");
        if (missing._tag === "RepositoryUnreachableError")
          assert.strictEqual(missing.reason, "not-installed");
        assert.deepStrictEqual(coverageReads, [[covered], [added], [added]]);
        assert.deepStrictEqual(mints, [
          [covered, "read"],
          [covered, "write"],
          [added, "write"],
        ]);
      }),
  );

  it.effect("reads coverage again after GitHub refuses a token for a covered repository", () =>
    Effect.gen(function* () {
      const installed = new Set([covered]);
      const { coverageReads, provide } = appIdentity(installed);
      const [refused, missing] = yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        yield* identity.repositoryToken(covered, "write");
        // The repository leaves the installation while the coverage is cached.
        installed.delete(covered);
        const refused = yield* identity.repositoryToken(covered, "write").pipe(Effect.flip);
        const missing = yield* identity.repositoryToken(covered, "write").pipe(Effect.flip);
        return [refused, missing] as const;
      }).pipe(provide);
      assert.strictEqual(refused._tag, "GitHubApiError");
      assert.strictEqual(missing._tag, "RepositoryUnreachableError");
      assert.deepStrictEqual(coverageReads, [[covered], [covered]]);
    }),
  );
});
