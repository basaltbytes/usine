import { type RepositoryName, splitRepositoryName } from "@usine/core/repository";
import { DateTime, Match, Option } from "effect";
import type { GitHubAccount } from "../account.ts";
import type { AccessProblem } from "./problem.ts";

export const FIX_GITHUB_ACCESS_GUIDE = "https://docs.usine.dev/guides/fix-github-access/";

/** The text that explains an access problem and its fix. */
export interface AccessProblemCopy {
  /** A fragment without a final period. */
  readonly title: string;
  /** Sentences: the cause, then what to do. */
  readonly detail: string;
  /** The GitHub page or guide section where the fix is done. */
  readonly link: Option.Option<{ readonly label: string; readonly url: string }>;
}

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

const pronoun = (items: ReadonlyArray<string>): string => (items.length === 1 ? "it" : "them");

const isOrganization = (account: GitHubAccount): boolean => account.type === "Organization";

const link = (label: string, url: string): AccessProblemCopy["link"] => Option.some({ label, url });

const guide = (section: string): AccessProblemCopy["link"] =>
  link("Open guide", `${FIX_GITHUB_ACCESS_GUIDE}#${section}`);

/** Returns the title, detail, and link that explain `problem` to the operator. */
export const accessProblemCopy = (problem: AccessProblem): AccessProblemCopy =>
  Match.valueTags(problem, {
    AppCredentialsRejected: ({ appId, status, reason }) => ({
      title: `GitHub rejected the credentials of App ${appId}`,
      detail: `${reason === "" ? `GitHub answered with HTTP ${status}.` : `GitHub answered: ${reason.replace(/\.$/u, "")}.`} The App was deleted, its private key was revoked, or this computer's clock is wrong. Check the clock first. Otherwise, stop usine and run usine replace-github-app, then in setup create another App, or paste the App's credentials with a new private key under I already have an App.`,
      link: guide("rejected-app-credentials"),
    }),
    AppNotInstalled: ({ app, account, repositories }) => {
      const install = link("Install App", app.installUrl);
      if (repositories.length === 0) {
        return {
          title: "GitHub App not installed",
          detail: "Install the App on the account that owns your repositories.",
          link: install,
        };
      }
      const owner = account.login;
      const access = `Install the App on ${owner} with access to ${list(repositories.map(shortName))}.`;
      return {
        title: `GitHub App not installed on ${owner}`,
        detail: isOrganization(account)
          ? `${access} Only an owner of ${owner} can install it; other members can request the installation on the same page.`
          : access,
        link: install,
      };
    },
    AppOwnedByOtherAccount: ({ app, account, repositories }) => ({
      title: `GitHub App can't be installed on ${account.login}`,
      detail: `${app.owner.login} owns the App, and ${account.login} owns ${list(repositories)}. GitHub installs a private App only on the account that owns it. Transfer the App to ${account.login} under Advanced in the App settings, then ${isOrganization(account) ? `ask an owner of ${account.login} to install it.` : `install it on ${account.login}.`} To create another App under ${account.login} instead, stop usine and run usine replace-github-app.`,
      link: link("Open advanced settings", `${app.settingsUrl}/advanced`),
    }),
    AppInstallationRequested: ({ app, account, requester, requestedAt }) => ({
      title: `Waiting for an owner of ${account.login} to install the GitHub App`,
      detail: `${requester} requested the installation on ${DateTime.formatIsoDate(requestedAt)}, and GitHub emailed the owners of ${account.login}. An owner installs the App from the installation page.`,
      link: link("Open installation page", app.installUrl),
    }),
    AppInstalledMoreThanOnce: ({ installations }) => {
      const title = `GitHub App installed on ${installations.length} accounts`;
      const using = installations.filter(({ repositories }) => repositories.length > 0);
      const logins = (summaries: typeof installations) =>
        summaries.map(({ account }) => account.login);
      const openInstallation = (summary: (typeof installations)[number] | undefined) =>
        Option.flatMap(Option.fromNullishOr(summary), ({ account, settingsUrl }) =>
          link(`Open installation on ${account.login}`, settingsUrl),
        );
      if (using.length <= 1) {
        const unused = installations.filter(({ repositories }) => repositories.length === 0);
        return {
          title,
          detail: `usine works with one installation, and the App is installed on ${list(logins(installations))}. Uninstall it from ${list(logins(unused))}, which ${unused.length === 1 ? "has" : "have"} no repository in the registry.`,
          link: openInstallation(unused[0]),
        };
      }
      return {
        title,
        detail: `usine works with one installation, and the registry has repositories on ${list(logins(using))}. Keep the repositories of one account in the registry, and uninstall the App from the other ${installations.length === 2 ? "account" : "accounts"}.`,
        link: openInstallation(using[1]),
      };
    },
    AppInstallationSuspended: ({ account, settingsUrl, suspendedBy, suspendedAt }) => {
      const date = DateTime.formatIsoDate(suspendedAt);
      return {
        title: `GitHub App suspended on ${account.login}`,
        detail: `${Option.match(suspendedBy, {
          onNone: () => `The installation was suspended on ${date}.`,
          onSome: (login) => `${login} suspended the installation on ${date}.`,
        })} Select Unsuspend in the installation settings.`,
        link: link("Open installation", settingsUrl),
      };
    },
    AppPermissionsMissing: ({ app, missing }) => ({
      title: "GitHub App permissions missing",
      detail: `The App settings don't request ${list(missing.map(permissionLabel))}. Set ${pronoun(missing)} under Permissions in the App settings; GitHub then asks each installation to accept the change.`,
      link: link("Open permissions", `${app.settingsUrl}/permissions`),
    }),
    AppPermissionsNotAccepted: ({ account, settingsUrl, missing }) => ({
      title: `Permission change not accepted on ${account.login}`,
      detail: `The App settings request ${list(missing.map(permissionLabel))}, and the installation on ${account.login} doesn't grant ${pronoun(missing)} yet. ${isOrganization(account) ? `An owner of ${account.login}` : account.login} accepts the change in the installation settings.`,
      link: link("Open installation", settingsUrl),
    }),
    AppRepositoryNotSelected: ({ repository, account, settingsUrl }) => {
      const name = shortName(repository);
      const add = `The installation on ${account.login} has access to selected repositories only. Add ${name} under Repository access in the installation settings.`;
      return {
        title: `${repository} not in the GitHub App installation`,
        detail: isOrganization(account)
          ? `${add} An owner of ${account.login}, or an admin of ${name}, can add it.`
          : add,
        link: link("Open installation", settingsUrl),
      };
    },
    RepositoryRenamed: ({ repository, current }) => ({
      title: `${repository} is now ${current}`,
      detail: `GitHub redirects ${repository} to ${current}. Replace ${repository} with ${current} in the registry.`,
      link: guide("renamed-transferred-or-deleted-repository"),
    }),
    RepositoryNotFound: ({ repository, ownerMissing }) => {
      if (ownerMissing) {
        const { owner } = splitRepositoryName(repository);
        return {
          title: `No GitHub account named ${owner}`,
          detail: `The registry lists ${repository}, and GitHub has no account named ${owner}. Replace it with the owner and name of your repository.`,
          link: guide("change-the-registry"),
        };
      }
      return {
        title: `${repository} not found`,
        detail: `GitHub returns no repository named ${repository} to usine. The repository was deleted, renamed, or transferred, or the name in the registry is wrong. Correct the name in the registry.`,
        link: guide("renamed-transferred-or-deleted-repository"),
      };
    },
  });

/**
 * Returns `${title}. ${detail}`, then ` ${label}: ${url}` when there's a link. For plain-text
 * places: conversations, attempt failures, logs, and the CLI.
 */
export const accessProblemText = (problem: AccessProblem): string => {
  const { title, detail, link: fix } = accessProblemCopy(problem);
  return Option.match(fix, {
    onNone: () => `${title}. ${detail}`,
    onSome: ({ label, url }) => `${title}. ${detail} ${label}: ${url}`,
  });
};
