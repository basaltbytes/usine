import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import {
  AccessProblem,
  AppCredentialsRejected,
  AppIdentity,
  AppInstallationRequested,
  AppInstallationSuspended,
  AppInstalledMoreThanOnce,
  AppNotInstalled,
  AppOwnedByOtherAccount,
  AppPermissionsMissing,
  AppPermissionsNotAccepted,
  AppRepositoryNotSelected,
  GitHubAccount,
  InstallationSummary,
  RepositoryNotFound,
  RepositoryRenamed,
} from "@usine/api/github";
import type { GitHubAccount as GitHubAccountRecord } from "@usine/github/account";
import {
  AccessProblem as AccessProblemRecord,
  type AccessReport,
  type AppIdentity as AppIdentityRecord,
  accessProblemCopy,
  accessProblemKey,
} from "@usine/github/diagnosis";
import { Notice, OpenAction } from "@usine/core/display";
import { MessageCode } from "@usine/core/message";
import { DateTime, Match, Option, Schema } from "effect";
import {
  type AccessCheckFailure,
  isAccessRefusal,
  type RefusalFacts,
} from "../../github-access/github-access.ts";
import type { LabelPreflightFinding } from "@usine/api/needs";
import type { RepositoryPollFailure } from "@usine/api/needs";
import { isTokenUnavailable } from "../../polling/token.ts";
import { ReadyOverview } from "@usine/api/overview";
import { AccessProblemEntry, GitHubAccessView } from "@usine/api/github";
import {
  GitHubAccessCheckFailedFact,
  GitHubAccessFact,
  type NeedFact,
} from "../needs/fact.ts";

/** The failed checks in a row after which Needs attention says that checks fail. */
const FAILING_AFTER = 3;

/** Returns the contract's copy of `account`, a record of `@usine/github`. */
export const gitHubAccountView = ({ login, type }: GitHubAccountRecord): GitHubAccount =>
  GitHubAccount.make({ login, type });

const appIdentityView = ({ slug, owner, settingsUrl, installUrl }: AppIdentityRecord) =>
  AppIdentity.make({ slug, owner: gitHubAccountView(owner), settingsUrl, installUrl });

/** Returns the contract's copy of `problem`, a record of `@usine/github`. */
export const accessProblemView = (problem: AccessProblemRecord): AccessProblem =>
  Match.valueTags(problem, {
    AppCredentialsRejected: ({ appId, status, reason }): AccessProblem =>
      AppCredentialsRejected.make({ appId, status, reason }),
    AppNotInstalled: ({ app, account, repositories }): AccessProblem =>
      AppNotInstalled.make({
        app: appIdentityView(app),
        account: gitHubAccountView(account),
        repositories,
      }),
    AppOwnedByOtherAccount: ({ app, account, repositories }): AccessProblem =>
      AppOwnedByOtherAccount.make({
        app: appIdentityView(app),
        account: gitHubAccountView(account),
        repositories,
      }),
    AppInstallationRequested: ({
      app,
      account,
      requester,
      requestedAt,
      repositories,
    }): AccessProblem =>
      AppInstallationRequested.make({
        app: appIdentityView(app),
        account: gitHubAccountView(account),
        requester,
        requestedAt,
        repositories,
      }),
    AppInstalledMoreThanOnce: ({ app, installations }): AccessProblem =>
      AppInstalledMoreThanOnce.make({
        app: appIdentityView(app),
        installations: installations.map(({ account, settingsUrl, repositories }) =>
          InstallationSummary.make({
            account: gitHubAccountView(account),
            settingsUrl,
            repositories,
          }),
        ),
      }),
    AppInstallationSuspended: ({
      app,
      account,
      settingsUrl,
      suspendedBy,
      suspendedAt,
    }): AccessProblem =>
      AppInstallationSuspended.make({
        app: appIdentityView(app),
        account: gitHubAccountView(account),
        settingsUrl,
        suspendedBy,
        suspendedAt,
      }),
    AppPermissionsMissing: ({ app, missing }): AccessProblem =>
      AppPermissionsMissing.make({ app: appIdentityView(app), missing }),
    AppPermissionsNotAccepted: ({ app, account, settingsUrl, missing }): AccessProblem =>
      AppPermissionsNotAccepted.make({
        app: appIdentityView(app),
        account: gitHubAccountView(account),
        settingsUrl,
        missing,
      }),
    AppRepositoryNotSelected: ({ app, repository, account, settingsUrl }): AccessProblem =>
      AppRepositoryNotSelected.make({
        app: appIdentityView(app),
        repository,
        account: gitHubAccountView(account),
        settingsUrl,
      }),
    RepositoryRenamed: ({ repository, current }): AccessProblem =>
      RepositoryRenamed.make({ repository, current }),
    RepositoryNotFound: ({ repository, ownerMissing }): AccessProblem =>
      RepositoryNotFound.make({ repository, ownerMissing }),
  });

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

// The contract's problem is already valid, and both schemas have the same JSON form.
// @effect-diagnostics-next-line schemaSync:off
const encodeProblem = Schema.encodeSync(Schema.toCodecJson(AccessProblem));
// @effect-diagnostics-next-line schemaSync:off
const decodeRecord = Schema.decodeUnknownSync(Schema.toCodecJson(AccessProblemRecord));
// The JSON of a problem is an object.
// @effect-diagnostics-next-line schemaSync:off
const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject);

/** Returns `AppNotInstalled` as `app_not_installed`. */
const snakeCase = (tag: string): string =>
  tag.replaceAll(/[A-Z]/gu, (letter, index: number) =>
    index === 0 ? letter.toLowerCase() : `_${letter.toLowerCase()}`,
  );

/**
 * Returns the notice that explains `problem`: its title, its cause and fix, and the button that
 * opens the GitHub page or guide section of the fix. The code is `code_host.` and the problem's
 * kind in snake case, such as `code_host.app_not_installed`, and the data is the problem's JSON.
 */
export const accessProblemNotice = (problem: AccessProblem): Notice => {
  const data = encodeProblem(problem);
  const { title, detail, link } = accessProblemCopy(decodeRecord(data));
  return Notice.make({
    code: MessageCode.make(`code_host.${snakeCase(problem._tag)}`),
    data: jsonObject(data),
    severity: "error",
    title,
    message: detail,
    actions: Option.toArray(
      Option.map(link, ({ label, url }) => OpenAction.make({ label, url: new URL(url) })),
    ),
  });
};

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
  needs: ReadonlyArray<NeedFact>,
): Option.Option<(need: NeedFact) => boolean> => {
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
export const explainedRefusals = (needs: ReadonlyArray<NeedFact>): number =>
  Option.match(explainedBy(needs), {
    onNone: () => 0,
    onSome: (explained) => needs.filter(explained).length,
  });
