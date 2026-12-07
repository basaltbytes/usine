import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import {
  AccessProblem,
  type AccessReport,
  accessProblemKey,
  problemRepositories,
} from "@usine/github/diagnosis";
import { type Brand, DateTime, Match, Option, Schema } from "effect";
import {
  type AccessCheckFailure,
  isAccessRefusal,
  type RefusalFacts,
} from "../github-access/github-access.ts";
import type { LabelPreflightFinding } from "../label-reconciler.ts";
import { isTokenUnavailable, type RepositoryPollFailure } from "../polling/cycle.ts";
import { GitHubAccessCheckFailedNeed, GitHubAccessNeed, type NeedView } from "./need.ts";
import { ReadyOverview } from "./overview/view.ts";

/**
 * The age after which a report with problems no longer explains anything, in milliseconds. While
 * a problem lasts, a check runs every 60 seconds, so only failing checks leave a report this old.
 */
const STALE_AFTER_MS = 5 * 60 * 1_000;

/** The failed checks in a row after which Needs attention says that checks fail. */
const FAILING_AFTER = 3;

/** A GitHub access check: when it ended, and the problems it found. */
export class GitHubAccessView extends Schema.Class<
  GitHubAccessView,
  Brand.Brand<"@usine/orchestrator/operator/github-access/GitHubAccessView">
>("@usine/orchestrator/GitHubAccessView")({
  /** When the check ended, as an ISO 8601 timestamp; null before the first check ends. */
  checkedAt: Schema.NullOr(Schema.String),
  /** Problems that affect every repository first, then per account, then per repository. */
  problems: Schema.Array(AccessProblem),
}) {}

/** Returns the view of `report`. */
export const gitHubAccessView = (report: AccessReport): GitHubAccessView =>
  GitHubAccessView.make({
    checkedAt: DateTime.formatIso(report.checkedAt),
    problems: report.problems,
  });

/**
 * Returns `report` while it can explain refusals: a report without problems, or one whose
 * problems a check found less than 5 minutes before `now`, in epoch milliseconds.
 */
export const currentReport = (
  report: Option.Option<AccessReport>,
  now: number,
): Option.Option<AccessReport> =>
  Option.filter(
    report,
    ({ problems, checkedAt }) =>
      problems.length === 0 || now - DateTime.toEpochMillis(checkedAt) <= STALE_AFTER_MS,
  );

/** Returns one need for each problem of `report`, in the report's order. */
export const accessNeeds = (report: Option.Option<AccessReport>): ReadonlyArray<GitHubAccessNeed> =>
  Option.match(report, {
    onNone: () => [],
    onSome: ({ problems }) =>
      problems.map((problem) =>
        GitHubAccessNeed.make({ id: `github-access:${accessProblemKey(problem)}`, problem }),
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
export const accessNeedRevision = ({ id, problem }: GitHubAccessNeed) => {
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
): ReadonlyArray<GitHubAccessCheckFailedNeed> =>
  Option.match(
    Option.filter(failure, ({ failures }) => failures >= FAILING_AFTER),
    {
      onNone: () => [],
      onSome: ({ errorTag, message, since, failures }) => [
        GitHubAccessCheckFailedNeed.make({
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
 * Whether one of `problems` explains a failure on `repository`: GitHub refused the request with
 * 401, 403, or 404, or the App's installation or permissions refused it, and a problem names the
 * repository or stops every request of the App.
 */
const explainsRefusal = (
  problems: ReadonlyArray<AccessProblem>,
  failure: RefusalFacts & Pick<RepositoryPollFailure | LabelPreflightFinding, "repository">,
): boolean =>
  isAccessRefusal(failure) &&
  problems.some(
    (problem) =>
      blocksEveryRepository(problem) ||
      problemRepositories(problem).some(
        (name) => canonicalRepositoryName(name) === canonicalRepositoryName(failure.repository),
      ),
  );

/**
 * Returns whether an entry among `needs` explains a poll failure or label finding: a GitHub access
 * problem explains the refusals that it names, and the GitHub token entry explains every failure
 * of the token. `None` when no entry explains anything.
 */
const explainedBy = (
  needs: ReadonlyArray<NeedView>,
): Option.Option<(need: NeedView) => boolean> => {
  const problems = needs.flatMap((need) =>
    need._tag === "GitHubAccessNeed" ? [need.problem] : [],
  );
  const token = needs.some(({ _tag }) => _tag === "GitHubTokenNeed");
  if (problems.length === 0 && !token) return Option.none();
  const explains = (
    failure: RefusalFacts & Pick<RepositoryPollFailure | LabelPreflightFinding, "repository">,
  ) => (token && isTokenUnavailable(failure)) || explainsRefusal(problems, failure);
  return Option.some(
    (need) =>
      (need._tag === "PollFailureNeed" && explains(need.failure)) ||
      (need._tag === "PreflightFindingNeed" && explains(need.finding)),
  );
};

/**
 * Leaves out of `view` the poll failures and label findings that a GitHub access or GitHub token
 * entry of `view` explains, shown or dismissed. Run it on a member's view, so that a member who
 * can't see the entry still sees the failures.
 */
export const withoutExplainedRefusals = (view: ReadyOverview): ReadyOverview =>
  Option.match(explainedBy([...view.needsYou, ...view.dismissedNeeds]), {
    onNone: () => view,
    onSome: (explained) =>
      ReadyOverview.make({
        ...view,
        needsYou: view.needsYou.filter((need) => !explained(need)),
        dismissedNeeds: view.dismissedNeeds.filter((need) => !explained(need)),
      }),
  });

/** Counts the needs among `needs` that the GitHub access and token entries among them explain. */
export const explainedRefusals = (needs: ReadonlyArray<NeedView>): number =>
  Option.match(explainedBy(needs), {
    onNone: () => 0,
    onSome: (explained) => needs.filter(explained).length,
  });
