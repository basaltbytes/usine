import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import type { AccessProblem } from "@usine/api/github";
import {
  type AccessProblem as AccessProblemRecord,
  type AccessReport,
  accessProblemKey,
} from "@usine/github/diagnosis";
import { DateTime, Match, Option, Schema } from "effect";
import { accessProblemNotice, accessProblemView } from "../../github-access/explanation.ts";
import {
  type AccessCheckFailure,
  isAccessRefusal,
  type RefusalFacts,
} from "../../github-access/github-access.ts";
import { isTokenUnavailable } from "../../plugins/bundled/github/polling/token.ts";
import type { NeedView } from "@usine/api/needs";
import { AccessProblemEntry, GitHubAccessView } from "@usine/api/github";
import { GitHubAccessCheckFailedFact, GitHubAccessFact, type NeedFact } from "../needs/fact.ts";

/** The failed checks in a row after which Needs attention says that checks fail. */
const FAILING_AFTER = 3;

/** The registry repositories a problem names; empty for a problem that affects every repository. */
export const problemRepositories = (problem: AccessProblem): ReadonlyArray<RepositoryName> =>
  Match.valueTags(problem, {
    AppCredentialsRejected: () => [],
    AppNotInstalled: ({ repositories }) => repositories,
    AppOwnedByOtherAccount: ({ repositories }) => repositories,
    AppInstallationRequested: ({ repositories }) => repositories,
    AppInstalledMoreThanOnce: () => [],
    AppInstallationSuspended: () => [],
    AppPermissionsMissing: () => [],
    AppPermissionsNotAccepted: () => [],
    AppRepositoryNotSelected: ({ repository }) => [repository],
    RepositoryRenamed: ({ repository }) => [repository],
    RepositoryNotFound: ({ repository }) => [repository],
  });

/** Returns `problem` with the notice that explains it. */
export const accessProblemEntry = (problem: AccessProblemRecord): AccessProblemEntry => {
  const view = accessProblemView(problem);
  return AccessProblemEntry.make({ problem: view, notice: accessProblemNotice(view) });
};

/** Returns the view of `report`. */
export const gitHubAccessView = (report: AccessReport): GitHubAccessView =>
  GitHubAccessView.make({
    checkedAt: DateTime.formatIso(report.checkedAt),
    problems: report.problems.map(accessProblemEntry),
  });

/** Returns one need for each problem of `report`, in the report's order. */
export const accessNeeds = (report: Option.Option<AccessReport>): ReadonlyArray<GitHubAccessFact> =>
  Option.match(report, {
    onNone: () => [],
    onSome: ({ problems }) =>
      problems.map((problem) =>
        GitHubAccessFact.make({
          id: `github-access:${accessProblemKey(problem)}`,
          problem: accessProblemView(problem),
        }),
      ),
  });

/** The part of a GitHub access entry's revision that every problem has. */
const AccessNeedRevision = Schema.TaggedStruct("GitHubAccessNeed", {
  id: Schema.String,
  problem: Schema.String,
  /** The registry repositories that the problem names, in lowercase and sorted. */
  repositories: Schema.Array(RepositoryName),
});

const lower = (login: string) => login.toLowerCase();

const sorted = <A extends string>(values: ReadonlyArray<A>): ReadonlyArray<A> => [...values].sort();

/**
 * Returns what identifies the problem of `need`: its kind, the App, and the accounts,
 * repositories, and permissions that it names. GitHub's message, times, people, and settings links
 * are left out, so a dismissal holds while later checks find the same problem and ends when it
 * names another account, repository, or permission.
 */
export const accessNeedRevision = ({ id, problem }: GitHubAccessFact) => {
  const common: typeof AccessNeedRevision.Type = {
    _tag: "GitHubAccessNeed",
    id,
    problem: problem._tag,
    repositories: sorted(
      problemRepositories(problem).map((repository) =>
        RepositoryName.make(canonicalRepositoryName(repository)),
      ),
    ),
  };
  const subject = Match.valueTags(problem, {
    AppCredentialsRejected: ({ appId }) => ({ appId }),
    AppNotInstalled: ({ app, account }) => ({ app: app.slug, account: lower(account.login) }),
    AppOwnedByOtherAccount: ({ app, account }) => ({
      app: app.slug,
      owner: lower(app.owner.login),
      account: lower(account.login),
    }),
    AppInstallationRequested: ({ app, account }) => ({
      app: app.slug,
      account: lower(account.login),
    }),
    AppInstalledMoreThanOnce: ({ app, installations }) => ({
      app: app.slug,
      accounts: sorted(installations.map(({ account }) => lower(account.login))),
    }),
    AppInstallationSuspended: ({ app, account }) => ({
      app: app.slug,
      account: lower(account.login),
    }),
    AppPermissionsMissing: ({ app, missing }) => ({ app: app.slug, missing: sorted(missing) }),
    AppPermissionsNotAccepted: ({ app, account, missing }) => ({
      app: app.slug,
      account: lower(account.login),
      missing: sorted(missing),
    }),
    AppRepositoryNotSelected: ({ app, account }) => ({
      app: app.slug,
      account: lower(account.login),
    }),
    RepositoryRenamed: ({ current }) => ({ current: canonicalRepositoryName(current) }),
    RepositoryNotFound: ({ ownerMissing }) => ({ ownerMissing }),
  });
  return { ...common, ...subject };
};

/**
 * Returns the repositories that a GitHub access entry's revision names, or `None` for the
 * revision of another entry.
 */
export const accessRevisionRepositories = (
  revision: string,
): Option.Option<ReadonlyArray<RepositoryName>> =>
  Option.map(
    Schema.decodeOption(Schema.fromJsonString(AccessNeedRevision))(revision),
    ({ repositories }) => repositories,
  );

/** Returns the need that says that checks fail, once 3 or more failed in a row. */
export const accessCheckNeeds = (
  failure: Option.Option<AccessCheckFailure>,
): ReadonlyArray<GitHubAccessCheckFailedFact> =>
  Option.match(
    Option.filter(failure, ({ failures }) => failures >= FAILING_AFTER),
    {
      onNone: () => [],
      onSome: ({ errorTag, message, since, failures }) => [
        GitHubAccessCheckFailedFact.make({
          id: "github-access-check",
          errorTag,
          message,
          since: DateTime.formatIso(since),
          failures,
        }),
      ],
    },
  );

/**
 * Whether `problem` stops every request of the App, polling included, whatever the repository:
 * GitHub rejects its credentials, it has several installations or a suspended one, or the
 * installation lacks a permission that usine requires.
 */
const blocksEveryRepository = (problem: AccessProblem): boolean =>
  Match.valueTags(problem, {
    AppCredentialsRejected: () => true,
    AppInstalledMoreThanOnce: () => true,
    AppInstallationSuspended: () => true,
    AppPermissionsMissing: () => true,
    AppPermissionsNotAccepted: () => true,
    AppNotInstalled: () => false,
    AppOwnedByOtherAccount: () => false,
    AppInstallationRequested: () => false,
    AppRepositoryNotSelected: () => false,
    RepositoryRenamed: () => false,
    RepositoryNotFound: () => false,
  });

/**
 * Whether one of `problems` explains `refusal` of a request on `repository`: GitHub refused the
 * request with 401, 403, or 404, or the App's installation or permissions refused it, and a
 * problem names the repository or stops every request of the App.
 */
const explainsRefusal = (
  problems: ReadonlyArray<AccessProblem>,
  refusal: RefusalFacts,
  repository: Option.Option<RepositoryName>,
): boolean =>
  isAccessRefusal(refusal) &&
  problems.some(
    (problem) =>
      blocksEveryRepository(problem) ||
      Option.exists(repository, (refused) =>
        problemRepositories(problem).some(
          (name) => canonicalRepositoryName(name) === canonicalRepositoryName(refused),
        ),
      ),
  );

/**
 * Returns whether the entries among `needs` explain a request's refusal on a repository: a
 * GitHub access problem explains the refusals that it names, and the GitHub token entry explains
 * every refusal of the token. `None` when `needs` has neither entry.
 */
export const refusalsExplainedBy = (
  needs: ReadonlyArray<NeedFact | NeedView>,
): Option.Option<(refusal: RefusalFacts, repository: Option.Option<RepositoryName>) => boolean> => {
  const problems = needs.flatMap((need) =>
    need._tag === "GitHubAccessNeed" ? [need.problem] : [],
  );
  const token = needs.some(({ _tag }) => _tag === "GitHubTokenNeed");
  if (problems.length === 0 && !token) return Option.none();
  return Option.some(
    (refusal, repository) =>
      (token && isTokenUnavailable(refusal)) || explainsRefusal(problems, refusal, repository),
  );
};
