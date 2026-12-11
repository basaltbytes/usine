import type { MessageEntry } from "@usine/core/message";
import { type RepositoryName, splitRepositoryName } from "@usine/core/repository";
import { Match, Option, Schema } from "effect";
import type { AccessProblem, GitHubAccount } from "../github/records.ts";
import { entries } from "./entry.ts";

// The data of the notice of each GitHub access problem. A list, such as `repositories`, is
// written out with its separators, such as `api, web, and 2 more`. No template holds an instant: a
// client shows a problem's times from the problem's typed fields.

/** The data of each access problem's code. */
export const accessProblemData = {
  "code_host.app_credentials_rejected": Schema.Struct({
    appId: Schema.String,
    status: Schema.Int,
    /** GitHub's answer, without a final period, or `""` when it gave none. */
    reason: Schema.String,
    answered: Schema.Boolean,
  }),
  "code_host.app_not_installed": Schema.Struct({
    account: Schema.String,
    repositories: Schema.String,
    repositoryCount: Schema.Int,
    organization: Schema.Boolean,
  }),
  "code_host.app_owned_by_other_account": Schema.Struct({
    owner: Schema.String,
    account: Schema.String,
    repositories: Schema.String,
    organization: Schema.Boolean,
  }),
  "code_host.app_installation_requested": Schema.Struct({
    account: Schema.String,
    requester: Schema.String,
  }),
  "code_host.app_installed_more_than_once": Schema.Struct({
    count: Schema.Int,
    accounts: Schema.String,
    /** The accounts whose installation has repositories in the registry. */
    using: Schema.String,
    usingCount: Schema.Int,
    /** The accounts whose installation has no repository in the registry. */
    unused: Schema.String,
    unusedCount: Schema.Int,
  }),
  "code_host.app_installation_suspended": Schema.Struct({
    account: Schema.String,
    /** Who suspended the installation, or `""` when GitHub doesn't say. */
    suspendedBy: Schema.String,
    known: Schema.Boolean,
  }),
  "code_host.app_permissions_missing": Schema.Struct({
    permissions: Schema.String,
    count: Schema.Int,
  }),
  "code_host.app_permissions_not_accepted": Schema.Struct({
    account: Schema.String,
    permissions: Schema.String,
    count: Schema.Int,
    organization: Schema.Boolean,
  }),
  "code_host.app_repository_not_selected": Schema.Struct({
    repository: Schema.String,
    name: Schema.String,
    account: Schema.String,
    organization: Schema.Boolean,
  }),
  "code_host.repository_renamed": Schema.Struct({
    repository: Schema.String,
    current: Schema.String,
  }),
  "code_host.repository_not_found": Schema.Struct({
    repository: Schema.String,
    owner: Schema.String,
    ownerMissing: Schema.Boolean,
  }),
};

/** A code of a GitHub access problem's notice. */
export type AccessProblemCode = keyof typeof accessProblemData;

/** The catalog entries of the GitHub access problems, one per code. */
export const accessProblemEntries: {
  readonly [Code in AccessProblemCode]: MessageEntry<(typeof accessProblemData)[Code]["Type"]>;
} = entries(accessProblemData, {
  "code_host.app_credentials_rejected": {
    title: "GitHub rejected the credentials of App {appId}",
    template:
      "{answered, select, true {GitHub answered: {reason}.} other {GitHub answered with HTTP {status}.}} The App was deleted, its private key was revoked, or this computer's clock is wrong. Check the clock first. Otherwise, stop usine and run usine replace-github-app, then in setup create another App, or paste the App's credentials with a new private key under I already have an App.",
  },
  "code_host.app_not_installed": {
    title:
      "{repositoryCount, plural, =0 {GitHub App not installed} other {GitHub App not installed on {account}}}",
    template:
      "{repositoryCount, plural, =0 {Install the App on the account that owns your repositories.} other {Install the App on {account} with access to {repositories}.{organization, select, true { Only an owner of {account} can install it; other members can request the installation on the same page.} other {}}}}",
  },
  "code_host.app_owned_by_other_account": {
    title: "GitHub App can't be installed on {account}",
    template:
      "{owner} owns the App, and {account} owns {repositories}. GitHub installs a private App only on the account that owns it. Transfer the App to {account} under Advanced in the App settings, then {organization, select, true {ask an owner of {account} to install it.} other {install it on {account}.}} To create another App under {account} instead, stop usine and run usine replace-github-app.",
  },
  "code_host.app_installation_requested": {
    title: "Waiting for an owner of {account} to install the GitHub App",
    template:
      "{requester} requested the installation, and GitHub emailed the owners of {account}. An owner installs the App from the installation page.",
  },
  "code_host.app_installed_more_than_once": {
    title: "GitHub App installed on {count} accounts",
    template:
      "{usingCount, plural, =0 {usine works with one installation, and the App is installed on {accounts}. Uninstall it from {unused}, which {unusedCount, plural, one {has} other {have}} no repository in the registry.} one {usine works with one installation, and the App is installed on {accounts}. Uninstall it from {unused}, which {unusedCount, plural, one {has} other {have}} no repository in the registry.} other {usine works with one installation, and the registry has repositories on {using}. Keep the repositories of one account in the registry, and uninstall the App from the other {count, plural, =2 {account} other {accounts}}.}}",
  },
  "code_host.app_installation_suspended": {
    title: "GitHub App suspended on {account}",
    template:
      "{known, select, true {{suspendedBy} suspended the installation.} other {The installation was suspended.}} Select Unsuspend in the installation settings.",
  },
  "code_host.app_permissions_missing": {
    title: "GitHub App permissions missing",
    template:
      "The App settings don't request {permissions}. Set {count, plural, one {it} other {them}} under Permissions in the App settings; GitHub then asks each installation to accept the change.",
  },
  "code_host.app_permissions_not_accepted": {
    title: "Permission change not accepted on {account}",
    template:
      "The App settings request {permissions}, and the installation on {account} doesn't grant {count, plural, one {it} other {them}} yet. {organization, select, true {An owner of {account}} other {{account}}} accepts the change in the installation settings.",
  },
  "code_host.app_repository_not_selected": {
    title: "{repository} not in the GitHub App installation",
    template:
      "The installation on {account} has access to selected repositories only. Add {name} under Repository access in the installation settings.{organization, select, true { An owner of {account}, or an admin of {name}, can add it.} other {}}",
  },
  "code_host.repository_renamed": {
    title: "{repository} is now {current}",
    template:
      "GitHub redirects {repository} to {current}. Replace {repository} with {current} in the registry.",
  },
  "code_host.repository_not_found": {
    title:
      "{ownerMissing, select, true {No GitHub account named {owner}} other {{repository} not found}}",
    template:
      "{ownerMissing, select, true {The registry lists {repository}, and GitHub has no account named {owner}. Replace it with the owner and name of your repository.} other {GitHub returns no repository named {repository} to usine. The repository was deleted, renamed, or transferred, or the name in the registry is wrong. Correct the name in the registry.}}",
  },
});

/** The code of an access problem's notice, and the data that its sentence is built from. */
export type AccessProblemMessage = {
  readonly [Code in AccessProblemCode]: {
    readonly code: Code;
    readonly data: (typeof accessProblemData)[Code]["Type"];
  };
}[AccessProblemCode];

/** The App settings labels of repository permission names. */
const PERMISSION_NAMES = new Map([
  ["checks", "Checks"],
  ["contents", "Contents"],
  ["issues", "Issues"],
  ["metadata", "Metadata"],
  ["pull_requests", "Pull requests"],
  ["workflows", "Workflows"],
]);

/** The App settings labels of permission levels. */
const LEVEL_NAMES = new Map([
  ["read", "Read-only"],
  ["write", "Read and write"],
]);

/** Returns `a`, `a and b`, `a, b, and c`, or past three items `a, b, and 2 more`. */
const list = (items: ReadonlyArray<string>): string => {
  const [first = "", second = "", third = ""] = items;
  if (items.length <= 1) return first;
  if (items.length === 2) return `${first} and ${second}`;
  if (items.length === 3) return `${first}, ${second}, and ${third}`;
  return `${first}, ${second}, and ${items.length - 2} more`;
};

/** Returns the App settings label of a `name:level` permission, such as `Contents: Read and write`. */
const permissionLabel = (permission: string): string => {
  const [name = "", level = ""] = permission.split(":");
  return `${PERMISSION_NAMES.get(name) ?? name}: ${LEVEL_NAMES.get(level) ?? level}`;
};

const shortName = (repository: RepositoryName): string => splitRepositoryName(repository).name;

const isOrganization = (account: GitHubAccount): boolean => account.type === "Organization";

/** Returns the code of `problem`'s notice, and the data of its catalog entry. */
export const accessProblemMessage = (problem: AccessProblem): AccessProblemMessage =>
  Match.valueTags(problem, {
    AppCredentialsRejected: ({ appId, status, reason }): AccessProblemMessage => ({
      code: "code_host.app_credentials_rejected",
      data: {
        appId: String(appId),
        status,
        reason: reason.replace(/\.$/u, ""),
        answered: reason !== "",
      },
    }),
    AppNotInstalled: ({ account, repositories }): AccessProblemMessage => ({
      code: "code_host.app_not_installed",
      data: {
        account: account.login,
        repositories: list(repositories.map(shortName)),
        repositoryCount: repositories.length,
        organization: isOrganization(account),
      },
    }),
    AppOwnedByOtherAccount: ({ app, account, repositories }): AccessProblemMessage => ({
      code: "code_host.app_owned_by_other_account",
      data: {
        owner: app.owner.login,
        account: account.login,
        repositories: list(repositories),
        organization: isOrganization(account),
      },
    }),
    AppInstallationRequested: ({ account, requester }): AccessProblemMessage => ({
      code: "code_host.app_installation_requested",
      data: { account: account.login, requester },
    }),
    AppInstalledMoreThanOnce: ({ installations }): AccessProblemMessage => {
      const logins = (summaries: typeof installations) =>
        summaries.map(({ account }) => account.login);
      const using = installations.filter(({ repositories }) => repositories.length > 0);
      const unused = installations.filter(({ repositories }) => repositories.length === 0);
      return {
        code: "code_host.app_installed_more_than_once",
        data: {
          count: installations.length,
          accounts: list(logins(installations)),
          using: list(logins(using)),
          usingCount: using.length,
          unused: list(logins(unused)),
          unusedCount: unused.length,
        },
      };
    },
    AppInstallationSuspended: ({ account, suspendedBy }): AccessProblemMessage => ({
      code: "code_host.app_installation_suspended",
      data: {
        account: account.login,
        suspendedBy: Option.getOrElse(suspendedBy, () => ""),
        known: Option.isSome(suspendedBy),
      },
    }),
    AppPermissionsMissing: ({ missing }): AccessProblemMessage => ({
      code: "code_host.app_permissions_missing",
      data: { permissions: list(missing.map(permissionLabel)), count: missing.length },
    }),
    AppPermissionsNotAccepted: ({ account, missing }): AccessProblemMessage => ({
      code: "code_host.app_permissions_not_accepted",
      data: {
        account: account.login,
        permissions: list(missing.map(permissionLabel)),
        count: missing.length,
        organization: isOrganization(account),
      },
    }),
    AppRepositoryNotSelected: ({ repository, account }): AccessProblemMessage => ({
      code: "code_host.app_repository_not_selected",
      data: {
        repository,
        name: shortName(repository),
        account: account.login,
        organization: isOrganization(account),
      },
    }),
    RepositoryRenamed: ({ repository, current }): AccessProblemMessage => ({
      code: "code_host.repository_renamed",
      data: { repository, current },
    }),
    RepositoryNotFound: ({ repository, ownerMissing }): AccessProblemMessage => ({
      code: "code_host.repository_not_found",
      data: { repository, owner: splitRepositoryName(repository).owner, ownerMissing },
    }),
  });
