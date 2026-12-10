import { assert, describe, it } from "@effect/vitest";
import { AccessProblem as AccessProblemView } from "@usine/api/github";
import { RepositoryName } from "@usine/core/repository";
import { GitHubAccount } from "@usine/github/account";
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
  InstallationSummary,
  RepositoryNotFound,
  RepositoryRenamed,
} from "@usine/github/diagnosis";
import { AppId, AppSlug } from "@usine/github/github-app";
import { DateTime, Effect, Option, Schema } from "effect";
import { accessProblemView } from "../../src/operator/github-access/projection.ts";

const owner = GitHubAccount.make({ login: "andril-huco", type: "User" });
const account = GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" });
const repository = RepositoryName.make("Humans-Connexion/website");
const settingsUrl = "https://github.com/organizations/Humans-Connexion/settings/installations/9";
const at = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");
const app = AppIdentity.make({
  slug: AppSlug.make("usine-andril"),
  owner,
  settingsUrl: "https://github.com/settings/apps/usine-andril",
  installUrl: "https://github.com/apps/usine-andril/installations/new",
});

/** One problem of each variant, with every optional field present. */
const problems: ReadonlyArray<AccessProblem> = [
  AppCredentialsRejected.make({ appId: AppId.make(123), status: 401, reason: "Bad credentials" }),
  AppNotInstalled.make({ app, account, repositories: [repository] }),
  AppOwnedByOtherAccount.make({ app, account, repositories: [repository] }),
  AppInstallationRequested.make({
    app,
    account,
    requester: "octocat",
    requestedAt: at,
    repositories: [repository],
  }),
  AppInstalledMoreThanOnce.make({
    app,
    installations: [
      InstallationSummary.make({ account: owner, settingsUrl, repositories: [] }),
      InstallationSummary.make({ account, settingsUrl, repositories: [repository] }),
    ],
  }),
  AppInstallationSuspended.make({
    app,
    account,
    settingsUrl,
    suspendedBy: Option.some("octocat"),
    suspendedAt: at,
  }),
  AppPermissionsMissing.make({ app, missing: ["contents:write"] }),
  AppPermissionsNotAccepted.make({ app, account, settingsUrl, missing: ["checks:write"] }),
  AppRepositoryNotSelected.make({ app, repository, account, settingsUrl }),
  RepositoryRenamed.make({ repository, current: RepositoryName.make("Humans-Connexion/site") }),
  RepositoryNotFound.make({ repository, ownerMissing: true }),
];

const encodeRecord = Schema.encodeEffect(AccessProblem);
const encodeView = Schema.encodeEffect(AccessProblemView);

describe("accessProblemView", () => {
  it("covers every variant", () => {
    assert.strictEqual(
      new Set(problems.map(({ _tag }) => _tag)).size,
      AccessProblem.members.length,
    );
  });

  for (const problem of problems)
    it.effect(`encodes ${problem._tag} as @usine/github does`, () =>
      Effect.gen(function* () {
        const view = yield* encodeView(accessProblemView(problem));
        const record = yield* encodeRecord(problem);
        assert.deepStrictEqual(view, record);
      }),
    );
});
