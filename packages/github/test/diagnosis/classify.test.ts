import { assert, describe, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Option } from "effect";
import { REQUIRED_REPOSITORY_PERMISSIONS } from "../../src/access.ts";
import { GitHubAccount } from "../../src/account.ts";
import {
  type AccessFacts,
  AppIdentity,
  AppInstallationRequested,
  AppInstallationSuspended,
  AppInstalledMoreThanOnce,
  AppNotInstalled,
  AppOwnedByOtherAccount,
  AppPermissionsMissing,
  AppPermissionsNotAccepted,
  AppRepositoryNotSelected,
  type InstallationFacts,
  InstallationSummary,
  RepositoryNotFound,
  RepositoryRenamed,
  classifyAccess,
} from "../../src/diagnosis/diagnosis.ts";
import { AppSlug, InstallationId } from "../../src/installation.ts";

const andril = GitHubAccount.make({ login: "andril-huco", type: "User" });
const humans = GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" });
const odoo = RepositoryName.make("Humans-Connexion/OSports_Odoo");

const app = AppIdentity.make({
  slug: AppSlug.make("usine-andril"),
  owner: andril,
  settingsUrl: "https://github.com/settings/apps/usine-andril",
  installUrl: "https://github.com/apps/usine-andril/installations/new",
});

const installedOn = (
  account: GitHubAccount,
  repositories: ReadonlyArray<string>,
  overrides: Partial<InstallationFacts> = {},
): InstallationFacts => ({
  id: InstallationId.make(77),
  account,
  selection: "all",
  permissions: REQUIRED_REPOSITORY_PERMISSIONS,
  suspended: Option.none(),
  settingsUrl: `https://github.com/settings/installations/77`,
  repositories: Option.some(repositories.map((name) => RepositoryName.make(name))),
  ...overrides,
});

const facts = (overrides: Partial<AccessFacts>): AccessFacts => ({
  app,
  appPermissions: REQUIRED_REPOSITORY_PERMISSIONS,
  installations: [],
  requests: [],
  owners: [],
  probes: new Map(),
  ...overrides,
});

describe("classifyAccess", () => {
  it("reports that a repository's organization can't install an App another account owns", () => {
    const result = classifyAccess(
      [odoo],
      facts({
        installations: [installedOn(andril, ["andril-huco/notes"])],
        owners: [humans],
        probes: new Map([["humans-connexion/osports_odoo", { _tag: "Invisible" }]]),
      }),
    );
    assert.deepStrictEqual(result, {
      problems: [AppOwnedByOtherAccount.make({ app, account: humans, repositories: [odoo] })],
      covered: [],
    });
  });

  it("covers the registry repositories that the installation lists, ignoring case", () => {
    const result = classifyAccess(
      [odoo],
      facts({
        installations: [installedOn(humans, ["humans-connexion/osports_odoo"])],
        owners: [humans],
      }),
    );
    assert.deepStrictEqual(result, { problems: [], covered: [odoo] });
  });

  it("reports a repository missing from an installation with selected repositories", () => {
    const website = RepositoryName.make("Humans-Connexion/website");
    const installation = installedOn(humans, ["Humans-Connexion/OSports_Odoo"], {
      selection: "selected",
    });
    const result = classifyAccess(
      [odoo, website],
      facts({
        installations: [installation],
        owners: [humans],
        probes: new Map([["humans-connexion/website", { _tag: "Invisible" }]]),
      }),
    );
    assert.deepStrictEqual(result, {
      problems: [
        AppRepositoryNotSelected.make({
          app,
          repository: website,
          account: humans,
          settingsUrl: installation.settingsUrl,
        }),
      ],
      covered: [odoo],
    });
  });

  it("reports the new name of a repository that GitHub redirects", () => {
    const renamed = RepositoryName.make("Humans-Connexion/odoo");
    const result = classifyAccess(
      [odoo],
      facts({
        installations: [installedOn(humans, ["Humans-Connexion/odoo"])],
        owners: [humans],
        probes: new Map([["humans-connexion/osports_odoo", { _tag: "Visible", name: renamed }]]),
      }),
    );
    assert.deepStrictEqual(result, {
      problems: [RepositoryRenamed.make({ repository: odoo, current: renamed })],
      covered: [],
    });
  });

  it("reports a repository that an installation on all its owner's repositories can't see", () => {
    const result = classifyAccess(
      [odoo],
      facts({
        installations: [installedOn(humans, ["Humans-Connexion/website"])],
        owners: [humans],
        probes: new Map([["humans-connexion/osports_odoo", { _tag: "Invisible" }]]),
      }),
    );
    assert.deepStrictEqual(result, {
      problems: [RepositoryNotFound.make({ repository: odoo, ownerMissing: false })],
      covered: [],
    });
  });

  it("reports a placeholder repository whose owner doesn't exist on GitHub", () => {
    const placeholder = RepositoryName.make("YOUR_ORG/YOUR_REPO");
    const result = classifyAccess(
      [placeholder],
      facts({
        installations: [installedOn(andril, [])],
        owners: [GitHubAccount.make({ login: "YOUR_ORG", type: "Missing" })],
        probes: new Map([["your_org/your_repo", { _tag: "Invisible" }]]),
      }),
    );
    assert.deepStrictEqual(result, {
      problems: [RepositoryNotFound.make({ repository: placeholder, ownerMissing: true })],
      covered: [],
    });
  });

  it("lists each installation's registry repositories when the App is installed twice", () => {
    const onAndril = installedOn(andril, [], {
      id: InstallationId.make(1),
      settingsUrl: "https://github.com/settings/installations/1",
      repositories: Option.none(),
    });
    const onHumans = installedOn(humans, [], {
      id: InstallationId.make(2),
      settingsUrl: "https://github.com/organizations/Humans-Connexion/settings/installations/2",
      repositories: Option.none(),
    });
    const result = classifyAccess(
      [odoo],
      facts({ installations: [onAndril, onHumans], owners: [humans] }),
    );
    assert.deepStrictEqual(result, {
      problems: [
        AppInstalledMoreThanOnce.make({
          app,
          installations: [
            InstallationSummary.make({
              account: andril,
              settingsUrl: onAndril.settingsUrl,
              repositories: [],
            }),
            InstallationSummary.make({
              account: humans,
              settingsUrl: onHumans.settingsUrl,
              repositories: [odoo],
            }),
          ],
        }),
      ],
      covered: [],
    });
  });

  it("reports both installations' repositories when the registry spans their accounts", () => {
    const notes = RepositoryName.make("andril-huco/notes");
    const onAndril = installedOn(andril, [], { id: InstallationId.make(1) });
    const onHumans = installedOn(humans, [], { id: InstallationId.make(2) });
    const result = classifyAccess(
      [odoo, notes],
      facts({ installations: [onAndril, onHumans], owners: [humans, andril] }),
    );
    const [problem] = result.problems;
    assert(problem?._tag === "AppInstalledMoreThanOnce");
    assert.deepStrictEqual(
      problem.installations.map(({ repositories }) => repositories),
      [[notes], [odoo]],
    );
  });

  it("reports a suspended installation and covers nothing", () => {
    const at = DateTime.makeUnsafe("2026-12-01T09:30:00Z");
    const installation = installedOn(humans, [], {
      suspended: Option.some({ at, by: Option.some("octocat") }),
      repositories: Option.none(),
    });
    const result = classifyAccess([odoo], facts({ installations: [installation] }));
    assert.deepStrictEqual(result, {
      problems: [
        AppInstallationSuspended.make({
          app,
          account: humans,
          settingsUrl: installation.settingsUrl,
          suspendedBy: Option.some("octocat"),
          suspendedAt: at,
        }),
      ],
      covered: [],
    });
  });

  it("reports a permission that the App settings don't request, ahead of repository problems", () => {
    const { issues: _issues, ...withoutIssues } = REQUIRED_REPOSITORY_PERMISSIONS;
    const result = classifyAccess(
      [odoo],
      facts({
        appPermissions: withoutIssues,
        installations: [installedOn(humans, [], { permissions: withoutIssues })],
        owners: [humans],
        probes: new Map([["humans-connexion/osports_odoo", { _tag: "Invisible" }]]),
      }),
    );
    assert.deepStrictEqual(result.problems, [
      AppPermissionsMissing.make({ app, missing: ["issues:write"] }),
      RepositoryNotFound.make({ repository: odoo, ownerMissing: false }),
    ]);
  });

  it("reports a permission that the App requests and the installation doesn't grant yet", () => {
    const installation = installedOn(humans, ["Humans-Connexion/OSports_Odoo"], {
      permissions: { ...REQUIRED_REPOSITORY_PERMISSIONS, contents: "read" },
    });
    const result = classifyAccess([odoo], facts({ installations: [installation] }));
    assert.deepStrictEqual(result, {
      problems: [
        AppPermissionsNotAccepted.make({
          app,
          account: humans,
          settingsUrl: installation.settingsUrl,
          missing: ["contents:write"],
        }),
      ],
      covered: [odoo],
    });
  });

  it("reports a pending installation request for the repository's account", () => {
    const website = RepositoryName.make("Humans-Connexion/website");
    const requestedAt = DateTime.makeUnsafe("2026-12-06T16:00:00Z");
    const result = classifyAccess(
      [odoo, website],
      facts({
        owners: [humans],
        requests: [{ account: humans, requester: "andril-huco", requestedAt }],
      }),
    );
    assert.deepStrictEqual(result, {
      problems: [
        AppInstallationRequested.make({
          app,
          account: humans,
          requester: "andril-huco",
          requestedAt,
          repositories: [odoo, website],
        }),
      ],
      covered: [],
    });
  });

  it("reports a public App as not installed on an account other than its owner's", () => {
    const acme = GitHubAccount.make({ login: "acme", type: "Organization" });
    const result = classifyAccess(
      [odoo],
      facts({
        installations: [installedOn(acme, ["acme/site"])],
        owners: [humans],
        probes: new Map([["humans-connexion/osports_odoo", { _tag: "Invisible" }]]),
      }),
    );
    assert.deepStrictEqual(result, {
      problems: [AppNotInstalled.make({ app, account: humans, repositories: [odoo] })],
      covered: [],
    });
  });

  it("reports the App as not installed on its owner when it has no installation", () => {
    const notes = RepositoryName.make("andril-huco/notes");
    const result = classifyAccess([notes], facts({ owners: [andril] }));
    assert.deepStrictEqual(result, {
      problems: [AppNotInstalled.make({ app, account: andril, repositories: [notes] })],
      covered: [],
    });
  });

  it("reports the App as not installed when the registry is empty and nothing is installed", () => {
    const result = classifyAccess([], facts({}));
    assert.deepStrictEqual(result, {
      problems: [AppNotInstalled.make({ app, account: andril, repositories: [] })],
      covered: [],
    });
  });
});
