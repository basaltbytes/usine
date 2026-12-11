import { RepositoryName } from "@usine/core/repository";
import { GitHubAccount } from "@usine/github/account";
import {
  type AccessProblem,
  AccessReport,
  AppIdentity,
  AppInstallationSuspended,
  AppOwnedByOtherAccount,
  GitHubAccessInspector,
  problemRepositories,
} from "@usine/github/diagnosis";
import { AppSlug } from "@usine/github/github-app";
import { DateTime, Effect, Layer, Option } from "effect";
import { accessProblemText } from "../../src/github-access/explanation.ts";
import { type AccessCheckFailure, GitHubAccess } from "../../src/github-access/github-access.ts";
import { fixedInstanceLayer } from "./current-instance.ts";
import { instance } from "./task.ts";

const andril = GitHubAccount.make({ login: "andril-huco", type: "User" });

/** A private App that the personal account `andril-huco` owns. */
export const personalApp = AppIdentity.make({
  slug: AppSlug.make("usine-andril"),
  owner: andril,
  settingsUrl: "https://github.com/settings/apps/usine-andril",
  installUrl: "https://github.com/apps/usine-andril/installations/new",
});

/** The incident: the App belongs to `andril-huco`, and the organization owns `repository`. */
export const ownedByOtherAccount = (repository: RepositoryName) => {
  const [owner = ""] = repository.split("/");
  return AppOwnedByOtherAccount.make({
    app: personalApp,
    account: GitHubAccount.make({ login: owner, type: "Organization" }),
    repositories: [repository],
  });
};

/** A problem that affects every repository. */
export const suspended = AppInstallationSuspended.make({
  app: personalApp,
  account: andril,
  settingsUrl: "https://github.com/settings/installations/9",
  suspendedBy: Option.some("andril-huco"),
  suspendedAt: DateTime.makeUnsafe("2026-12-06T16:00:00Z"),
});

/** A report checked at the epoch with `problems`. */
export const accessReport = (problems: AccessReport["problems"]) =>
  AccessReport.make({ checkedAt: DateTime.makeUnsafe(0), problems, covered: [] });

/**
 * A monitor whose latest report is `report`, after the failed checks `failure`; a check returns
 * the report, and an explanation is the text of the report's problem that names the repository.
 */
export const fixedGitHubAccess = (
  report: Option.Option<AccessReport>,
  failure: Option.Option<AccessCheckFailure> = Option.none(),
) =>
  Layer.succeed(GitHubAccess)({
    latest: Effect.succeed(report),
    failure: Effect.succeed(failure),
    check: Option.match(report, {
      onNone: () => Effect.die("this test's monitor never checks"),
      onSome: Effect.succeed,
    }),
    hint: Effect.void,
    explain: (repository) =>
      Effect.succeed(
        report.pipe(
          Option.flatMap(({ problems }) =>
            Option.fromUndefinedOr(
              problems.find((problem) => problemRepositories(problem).includes(repository)),
            ),
          ),
          Option.map(accessProblemText),
        ),
      ),
  });

/**
 * The incident for `repository` and a second repository of its organization, which a project
 * other than the one of `repository` can have.
 */
export const ownedByOtherAccountWithSibling = (repository: RepositoryName) =>
  AppOwnedByOtherAccount.make({
    ...ownedByOtherAccount(repository),
    repositories: [repository, RepositoryName.make(`${repository}-roadmap`)],
  });

/** The monitor itself, over an inspector whose every check finds `problems`. */
export const inspectedGitHubAccess = (problems: ReadonlyArray<AccessProblem>) =>
  instance.pipe(
    Effect.orDie,
    Effect.map((loaded) =>
      GitHubAccess.layer.pipe(
        Layer.provide(
          Layer.succeed(GitHubAccessInspector)({
            inspect: () =>
              Effect.map(DateTime.now, (checkedAt) =>
                AccessReport.make({ checkedAt, problems, covered: [] }),
              ),
          }),
        ),
        Layer.provide(fixedInstanceLayer(loaded)),
      ),
    ),
    Layer.unwrap,
  );
