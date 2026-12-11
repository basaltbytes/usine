import { assert, describe, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Option } from "effect";
import { plainText } from "@usine/core/message";
import { GitHubAccount } from "@usine/github/account";
import {
  type AccessProblem,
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
  InstallationSummary,
  RepositoryNotFound,
  RepositoryRenamed,
} from "@usine/github/diagnosis";
import { AppId, AppSlug } from "@usine/github/github-app";
import {
  accessProblemNotice,
  accessProblemText,
  accessProblemView,
} from "../src/github-access/explanation.ts";

const andril = GitHubAccount.make({ login: "andril-huco", type: "User" });
const humans = GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" });
const acme = GitHubAccount.make({ login: "acme", type: "Unknown" });
const odoo = RepositoryName.make("Humans-Connexion/OSports_Odoo");
const website = RepositoryName.make("Humans-Connexion/website");
const installationUrl =
  "https://github.com/organizations/Humans-Connexion/settings/installations/9";

const app = AppIdentity.make({
  slug: AppSlug.make("usine-andril"),
  owner: andril,
  settingsUrl: "https://github.com/settings/apps/usine-andril",
  installUrl: "https://github.com/apps/usine-andril/installations/new",
});

// The notice's title, its sentence without Markdown escapes, and its button.
const copyOf = (problem: AccessProblem) => {
  const { title, message, actions } = accessProblemNotice(accessProblemView(problem));
  const [action] = actions;
  return {
    title,
    detail: plainText(message),
    link:
      action === undefined
        ? null
        : { label: action.label, url: action._tag === "Open" ? action.url.href : null },
  };
};

describe("accessProblemText", () => {
  it("explains the incident: an App on a personal account and a repository in an organization", () => {
    const text = accessProblemText(
      AppOwnedByOtherAccount.make({ app, account: humans, repositories: [odoo] }),
    );
    assert.strictEqual(
      text,
      "GitHub App can't be installed on Humans-Connexion. andril-huco owns the App, and Humans-Connexion owns Humans-Connexion/OSports_Odoo. GitHub installs a private App only on the account that owns it. Transfer the App to Humans-Connexion under Advanced in the App settings, then ask an owner of Humans-Connexion to install it. To create another App under Humans-Connexion instead, stop usine and run usine replace-github-app. Open advanced settings: https://github.com/settings/apps/usine-andril/advanced",
    );
  });
});

describe("accessProblemNotice", () => {
  it("escapes the Markdown of a name in the sentence, not in the title", () => {
    const { title, message, code } = accessProblemNotice(
      accessProblemView(RepositoryNotFound.make({ repository: odoo, ownerMissing: false })),
    );
    assert.strictEqual(code, "code_host.repository_not_found");
    assert.strictEqual(title, "Humans-Connexion/OSports_Odoo not found");
    assert.match(
      message,
      /^GitHub returns no repository named Humans-Connexion\/OSports\\_Odoo to usine\./u,
    );
  });

  it("quotes GitHub's reason for rejecting the App credentials", () => {
    assert.deepStrictEqual(
      copyOf(
        AppCredentialsRejected.make({
          appId: AppId.make(12345),
          status: 401,
          reason: "A JSON web token could not be decoded",
        }),
      ),
      {
        title: "GitHub rejected the credentials of App 12345",
        detail:
          "GitHub answered: A JSON web token could not be decoded. The App was deleted, its private key was revoked, or this computer's clock is wrong. Check the clock first. Otherwise, stop usine and run usine replace-github-app, then in setup create another App, or paste the App's credentials with a new private key under I already have an App.",
        link: {
          label: "Open guide",
          url: "https://docs.usine.dev/guides/fix-github-access/#rejected-app-credentials",
        },
      },
    );
  });

  it("gives the HTTP status when GitHub rejects the credentials without a reason", () => {
    const { detail } = copyOf(
      AppCredentialsRejected.make({ appId: AppId.make(12345), status: 404, reason: "" }),
    );
    assert.match(detail, /^GitHub answered with HTTP 404\. The App was deleted/u);
  });

  it("asks to install the App when nothing is installed and the registry is empty", () => {
    assert.deepStrictEqual(
      copyOf(AppNotInstalled.make({ app, account: andril, repositories: [] })),
      {
        title: "GitHub App not installed",
        detail: "Install the App on the account that owns your repositories.",
        link: {
          label: "Install App",
          url: "https://github.com/apps/usine-andril/installations/new",
        },
      },
    );
  });

  it("says who installs the App on an organization", () => {
    assert.deepStrictEqual(
      copyOf(AppNotInstalled.make({ app, account: humans, repositories: [odoo, website] })),
      {
        title: "GitHub App not installed on Humans-Connexion",
        detail:
          "Install the App on Humans-Connexion with access to OSports_Odoo and website. Only an owner of Humans-Connexion can install it; other members can request the installation on the same page.",
        link: {
          label: "Install App",
          url: "https://github.com/apps/usine-andril/installations/new",
        },
      },
    );
  });

  it("asks to install the App on a personal account", () => {
    const notes = RepositoryName.make("andril-huco/notes");
    assert.strictEqual(
      copyOf(AppNotInstalled.make({ app, account: andril, repositories: [notes] })).detail,
      "Install the App on andril-huco with access to notes.",
    );
  });

  it("asks a personal account that doesn't own the App to install it once transferred", () => {
    const carol = GitHubAccount.make({ login: "carol", type: "User" });
    const notes = RepositoryName.make("carol/notes");
    assert.strictEqual(
      copyOf(AppOwnedByOtherAccount.make({ app, account: carol, repositories: [notes] })).detail,
      "andril-huco owns the App, and carol owns carol/notes. GitHub installs a private App only on the account that owns it. Transfer the App to carol under Advanced in the App settings, then install it on carol. To create another App under carol instead, stop usine and run usine replace-github-app.",
    );
  });

  it("names the member who requested the installation", () => {
    assert.deepStrictEqual(
      copyOf(
        AppInstallationRequested.make({
          app,
          account: humans,
          requester: "andril-huco",
          requestedAt: DateTime.makeUnsafe("2026-12-06T16:00:00Z"),
          repositories: [odoo],
        }),
      ),
      {
        title: "Waiting for an owner of Humans-Connexion to install the GitHub App",
        detail:
          "andril-huco requested the installation, and GitHub emailed the owners of Humans-Connexion. An owner installs the App from the installation page.",
        link: {
          label: "Open installation page",
          url: "https://github.com/apps/usine-andril/installations/new",
        },
      },
    );
  });

  it("names the installation to remove when only one covers the registry", () => {
    assert.deepStrictEqual(
      copyOf(
        AppInstalledMoreThanOnce.make({
          app,
          installations: [
            InstallationSummary.make({
              account: andril,
              settingsUrl: "https://github.com/settings/installations/1",
              repositories: [],
            }),
            InstallationSummary.make({
              account: humans,
              settingsUrl: installationUrl,
              repositories: [odoo],
            }),
          ],
        }),
      ),
      {
        title: "GitHub App installed on 2 accounts",
        detail:
          "usine works with one installation, and the App is installed on andril-huco and Humans-Connexion. Uninstall it from andril-huco, which has no repository in the registry.",
        link: {
          label: "Open installation on andril-huco",
          url: "https://github.com/settings/installations/1",
        },
      },
    );
  });

  it("asks to keep one account's repositories when several installations cover the registry", () => {
    assert.deepStrictEqual(
      copyOf(
        AppInstalledMoreThanOnce.make({
          app,
          installations: [
            InstallationSummary.make({
              account: humans,
              settingsUrl: installationUrl,
              repositories: [odoo],
            }),
            InstallationSummary.make({
              account: andril,
              settingsUrl: "https://github.com/settings/installations/1",
              repositories: [RepositoryName.make("andril-huco/notes")],
            }),
            InstallationSummary.make({
              account: acme,
              settingsUrl: "https://github.com/organizations/acme/settings/installations/3",
              repositories: [],
            }),
          ],
        }),
      ),
      {
        title: "GitHub App installed on 3 accounts",
        detail:
          "usine works with one installation, and the registry has repositories on Humans-Connexion and andril-huco. Keep the repositories of one account in the registry, and uninstall the App from the other accounts.",
        link: {
          label: "Open installation on andril-huco",
          url: "https://github.com/settings/installations/1",
        },
      },
    );
  });

  it("says who suspended the installation", () => {
    const suspended = (suspendedBy: Option.Option<string>) =>
      copyOf(
        AppInstallationSuspended.make({
          app,
          account: humans,
          settingsUrl: installationUrl,
          suspendedBy,
          suspendedAt: DateTime.makeUnsafe("2026-12-01T09:30:00Z"),
        }),
      );
    assert.deepStrictEqual(suspended(Option.some("octocat")), {
      title: "GitHub App suspended on Humans-Connexion",
      detail: "octocat suspended the installation. Select Unsuspend in the installation settings.",
      link: { label: "Open installation", url: installationUrl },
    });
    assert.strictEqual(
      suspended(Option.none()).detail,
      "The installation was suspended. Select Unsuspend in the installation settings.",
    );
  });

  it("lists the permissions that the App settings don't request", () => {
    assert.deepStrictEqual(
      copyOf(AppPermissionsMissing.make({ app, missing: ["contents:write", "checks:read"] })),
      {
        title: "GitHub App permissions missing",
        detail:
          "The App settings don't request Contents: Read and write and Checks: Read-only. Set them under Permissions in the App settings; GitHub then asks each installation to accept the change.",
        link: {
          label: "Open permissions",
          url: "https://github.com/settings/apps/usine-andril/permissions",
        },
      },
    );
  });

  it("shortens a list of more than three permissions", () => {
    const { detail } = copyOf(
      AppPermissionsMissing.make({
        app,
        missing: ["checks:read", "contents:write", "issues:write", "pull_requests:write"],
      }),
    );
    assert.match(
      detail,
      /^The App settings don't request Checks: Read-only, Contents: Read and write, and 2 more\. Set them/u,
    );
  });

  it("says who accepts a permission change on an organization", () => {
    assert.deepStrictEqual(
      copyOf(
        AppPermissionsNotAccepted.make({
          app,
          account: humans,
          settingsUrl: installationUrl,
          missing: ["issues:write"],
        }),
      ),
      {
        title: "Permission change not accepted on Humans-Connexion",
        detail:
          "The App settings request Issues: Read and write, and the installation on Humans-Connexion doesn't grant it yet. An owner of Humans-Connexion accepts the change in the installation settings.",
        link: { label: "Open installation", url: installationUrl },
      },
    );
  });

  it("asks a personal account to accept a permission change", () => {
    const { detail } = copyOf(
      AppPermissionsNotAccepted.make({
        app,
        account: andril,
        settingsUrl: "https://github.com/settings/installations/1",
        missing: ["contents:write", "pull_requests:write"],
      }),
    );
    assert.strictEqual(
      detail,
      "The App settings request Contents: Read and write and Pull requests: Read and write, and the installation on andril-huco doesn't grant them yet. andril-huco accepts the change in the installation settings.",
    );
  });

  it("says where to add a repository to an installation with selected repositories", () => {
    assert.deepStrictEqual(
      copyOf(
        AppRepositoryNotSelected.make({
          app,
          repository: odoo,
          account: humans,
          settingsUrl: installationUrl,
        }),
      ),
      {
        title: "Humans-Connexion/OSports_Odoo not in the GitHub App installation",
        detail:
          "The installation on Humans-Connexion has access to selected repositories only. Add OSports_Odoo under Repository access in the installation settings. An owner of Humans-Connexion, or an admin of OSports_Odoo, can add it.",
        link: { label: "Open installation", url: installationUrl },
      },
    );
  });

  it("gives the new name of a renamed repository", () => {
    assert.deepStrictEqual(
      copyOf(
        RepositoryRenamed.make({
          repository: odoo,
          current: RepositoryName.make("Humans-Connexion/odoo"),
        }),
      ),
      {
        title: "Humans-Connexion/OSports_Odoo is now Humans-Connexion/odoo",
        detail:
          "GitHub redirects Humans-Connexion/OSports_Odoo to Humans-Connexion/odoo. Replace Humans-Connexion/OSports_Odoo with Humans-Connexion/odoo in the registry.",
        link: {
          label: "Open guide",
          url: "https://docs.usine.dev/guides/fix-github-access/#renamed-transferred-or-deleted-repository",
        },
      },
    );
  });

  it("names the missing owner of a placeholder repository", () => {
    assert.deepStrictEqual(
      copyOf(
        RepositoryNotFound.make({
          repository: RepositoryName.make("YOUR_ORG/YOUR_REPO"),
          ownerMissing: true,
        }),
      ),
      {
        title: "No GitHub account named YOUR_ORG",
        detail:
          "The registry lists YOUR_ORG/YOUR_REPO, and GitHub has no account named YOUR_ORG. Replace it with the owner and name of your repository.",
        link: {
          label: "Open guide",
          url: "https://docs.usine.dev/guides/fix-github-access/#change-the-registry",
        },
      },
    );
  });

  it("lists the causes of a repository that GitHub doesn't return", () => {
    assert.deepStrictEqual(
      copyOf(RepositoryNotFound.make({ repository: odoo, ownerMissing: false })),
      {
        title: "Humans-Connexion/OSports_Odoo not found",
        detail:
          "GitHub returns no repository named Humans-Connexion/OSports_Odoo to usine. The repository was deleted, renamed, or transferred, or the name in the registry is wrong. Correct the name in the registry.",
        link: {
          label: "Open guide",
          url: "https://docs.usine.dev/guides/fix-github-access/#renamed-transferred-or-deleted-repository",
        },
      },
    );
  });
});
