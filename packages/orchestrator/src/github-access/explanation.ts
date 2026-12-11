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
import { accessProblemMessage, renderCore } from "@usine/api/messages";
import { Notice, OpenAction } from "@usine/core/display";
import { FIX_GITHUB_ACCESS_GUIDE } from "@usine/core/github-identity";
import { MessageCode, plainText } from "@usine/core/message";
import type { GitHubAccount as GitHubAccountRecord } from "@usine/github/account";
import type {
  AccessProblem as AccessProblemRecord,
  AppIdentity as AppIdentityRecord,
} from "@usine/github/diagnosis";
import { Match, Option } from "effect";

// What explains a GitHub access problem: its notice, from the core's catalog, and the same text
// for places that show plain text.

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

/** The GitHub page or guide section where the fix of a problem is done. */
interface FixLink {
  readonly label: string;
  readonly url: string;
}

const guide = (section: string): FixLink => ({
  label: "Open guide",
  url: `${FIX_GITHUB_ACCESS_GUIDE}#${section}`,
});

/** Returns the link that opens the fix of `problem`. */
const fixLink = (problem: AccessProblem): Option.Option<FixLink> =>
  Match.valueTags(problem, {
    AppCredentialsRejected: () => Option.some(guide("rejected-app-credentials")),
    AppNotInstalled: ({ app }) => Option.some({ label: "Install App", url: app.installUrl }),
    AppOwnedByOtherAccount: ({ app }) =>
      Option.some({ label: "Open advanced settings", url: `${app.settingsUrl}/advanced` }),
    AppInstallationRequested: ({ app }) =>
      Option.some({ label: "Open installation page", url: app.installUrl }),
    AppInstalledMoreThanOnce: ({ installations }) => {
      const using = installations.filter(({ repositories }) => repositories.length > 0);
      const unused = installations.filter(({ repositories }) => repositories.length === 0);
      return Option.map(
        Option.fromUndefinedOr(using.length <= 1 ? unused[0] : using[1]),
        ({ account, settingsUrl }) => ({
          label: `Open installation on ${account.login}`,
          url: settingsUrl,
        }),
      );
    },
    AppInstallationSuspended: ({ settingsUrl }) =>
      Option.some({ label: "Open installation", url: settingsUrl }),
    AppPermissionsMissing: ({ app }) =>
      Option.some({ label: "Open permissions", url: `${app.settingsUrl}/permissions` }),
    AppPermissionsNotAccepted: ({ settingsUrl }) =>
      Option.some({ label: "Open installation", url: settingsUrl }),
    AppRepositoryNotSelected: ({ settingsUrl }) =>
      Option.some({ label: "Open installation", url: settingsUrl }),
    RepositoryRenamed: () => Option.some(guide("renamed-transferred-or-deleted-repository")),
    RepositoryNotFound: ({ ownerMissing }) =>
      Option.some(
        guide(ownerMissing ? "change-the-registry" : "renamed-transferred-or-deleted-repository"),
      ),
  });

/**
 * Returns the notice that explains `problem`: its title, its cause and fix, and the button that
 * opens the GitHub page or guide section of the fix. The code is `code_host.` and the problem's
 * kind in snake case, such as `code_host.app_not_installed`.
 */
export const accessProblemNotice = (problem: AccessProblem): Notice => {
  const { code, data } = accessProblemMessage(problem);
  const rendered = renderCore(code, data);
  return Notice.make({
    code: MessageCode.make(code),
    data: rendered.data,
    severity: "error",
    title: Option.getOrElse(rendered.title, () => code),
    message: rendered.message,
    actions: Option.toArray(
      Option.flatMap(fixLink(problem), ({ label, url }) =>
        Option.map(Option.liftThrowable(() => new URL(url))(), (address) =>
          OpenAction.make({ label, url: address }),
        ),
      ),
    ),
  });
};

/**
 * Returns `${title}. ${sentence}`, then ` ${label}: ${url}` when the fix has a link, as plain text.
 * For conversations, attempt failures, and logs.
 */
export const accessProblemText = (problem: AccessProblemRecord): string => {
  const view = accessProblemView(problem);
  const { code, data } = accessProblemMessage(view);
  const rendered = renderCore(code, data);
  const text = `${Option.getOrElse(rendered.title, () => code)}. ${plainText(rendered.message)}`;
  return Option.match(fixLink(view), {
    onNone: () => text,
    onSome: ({ label, url }) => `${text} ${label}: ${url}`,
  });
};
