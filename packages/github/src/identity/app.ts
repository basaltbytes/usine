import type { LoopPermissions } from "@usine/core/loop";
import type { RepositoryName } from "@usine/core/repository";
import { Effect, Layer, SynchronizedRef } from "effect";
import type { CoveredProject, ProjectAccess } from "../access.ts";
import { isRefusal } from "../error.ts";
import { GitHubApp } from "../github-app.ts";
import {
  AppWriter,
  CheckRunAccess,
  GitHubIdentity,
  ReachableRepository,
  RepositoryToken,
  RepositoryUnreachableError,
} from "./identity.ts";

/** The git HTTPS user name that GitHub accepts with an installation token. */
const INSTALLATION_TOKEN_USERNAME = "x-access-token";

const accessOf = (access: ProjectAccess) =>
  access._tag === "CoveredProject"
    ? ReachableRepository.make({
        repository: access.repository,
        repositoryId: access.repositoryId,
      })
    : RepositoryUnreachableError.make({
        repository: access.repository,
        reason: "not-installed",
        message: access.message,
      });

/**
 * Provides the App identity: `GitHubApp` acts on GitHub, and each Attempt gets a token minted for
 * its repository alone (ADR 0011). Keeps the installation's coverage of each repository that an
 * Attempt used, reads it again once on a miss before it reports the repository as not installed,
 * and forgets it when GitHub refuses a mint for the repository.
 */
export const appIdentityLayer: Layer.Layer<GitHubIdentity, never, GitHubApp> = Layer.effect(
  GitHubIdentity,
  Effect.gen(function* () {
    const app = yield* GitHubApp;
    const covered = yield* SynchronizedRef.make(new Map<RepositoryName, CoveredProject>());

    const projectFor = Effect.fn("GitHubIdentity.app.projectFor")(function* (
      repository: RepositoryName,
    ) {
      yield* Effect.annotateCurrentSpan({ repository });
      const access = yield* SynchronizedRef.modifyEffect(covered, (current) =>
        Effect.gen(function* () {
          const found = current.get(repository);
          if (found !== undefined) {
            const kept: [ProjectAccess | undefined, typeof current] = [found, current];
            return kept;
          }
          const [read] = yield* app.projectAccess([repository]);
          const refreshed: [ProjectAccess | undefined, typeof current] = [
            read,
            read?._tag === "CoveredProject" ? new Map(current).set(repository, read) : current,
          ];
          return refreshed;
        }),
      );
      if (access?._tag === "CoveredProject") return access;
      yield* Effect.logInfo("The GitHub App installation doesn't cover the repository", {
        repository,
      });
      return yield* RepositoryUnreachableError.make({
        repository,
        reason: "not-installed",
        message: access?.message ?? `The GitHub App installation has no access to "${repository}"`,
      });
    });

    return GitHubIdentity.of({
      kind: "app",
      token: app.installationToken,
      writer: Effect.gen(function* () {
        const installation = yield* app.installation;
        const account = yield* app.botAccount;
        return AppWriter.make({ slug: installation.appSlug, account });
      }).pipe(Effect.withSpan("GitHubIdentity.app.writer")),
      repositories: app.repositories,
      repositoryAccess: Effect.fn("GitHubIdentity.app.repositoryAccess")(function* (
        registry: ReadonlyArray<RepositoryName>,
      ) {
        yield* Effect.annotateCurrentSpan({ repositories: registry.join(",") });
        const access = yield* app.projectAccess(registry);
        return access.map(accessOf);
      }),
      repositoryToken: Effect.fn("GitHubIdentity.app.repositoryToken")(function* (
        repository: RepositoryName,
        permissions: LoopPermissions,
      ) {
        yield* Effect.annotateCurrentSpan({ repository, permissions });
        const project = yield* projectFor(repository);
        const token = yield* app.workerToken(project, permissions).pipe(
          // A refusal can mean that the installation lost the repository or was replaced, so the
          // next token reads the coverage again.
          Effect.tapError((error) =>
            isRefusal(error)
              ? SynchronizedRef.update(covered, (current) => {
                  const next = new Map(current);
                  next.delete(repository);
                  return next;
                }).pipe(
                  Effect.andThen(
                    Effect.logInfo(
                      "GitHub refused a token for the repository; its installation coverage is read again for the next token",
                      { repository, errorTag: error._tag, message: error.message },
                    ),
                  ),
                )
              : Effect.void,
          ),
        );
        return RepositoryToken.make({
          value: token.value,
          expiresAt: token.expiresAt,
          username: INSTALLATION_TOKEN_USERNAME,
        });
      }),
      checkRuns: app.installation.pipe(
        Effect.map((installation) =>
          CheckRunAccess.make({ post: installation.checks, ownApps: [installation.appSlug] }),
        ),
        Effect.withSpan("GitHubIdentity.app.checkRuns"),
      ),
    });
  }),
);
