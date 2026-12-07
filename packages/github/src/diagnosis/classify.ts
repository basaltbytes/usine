import {
  type RepositoryName,
  canonicalRepositoryName,
  splitRepositoryName,
} from "@usine/core/repository";
import { Array as Arr, type DateTime, Option } from "effect";
import { missingPermissions } from "../access.ts";
import { GitHubAccount } from "../account.ts";
import type { InstallationId } from "../installation.ts";
import {
  type AccessProblem,
  type AccessReport,
  type AppIdentity,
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
} from "./problem.ts";

/** What GitHub returned about one installation of the App. */
export interface InstallationFacts {
  readonly id: InstallationId;
  readonly account: GitHubAccount;
  readonly selection: "all" | "selected";
  /** The repository permissions that the installation grants, by name. */
  readonly permissions: Readonly<Record<string, string>>;
  readonly suspended: Option.Option<{
    readonly at: DateTime.Utc;
    /** The login that suspended the installation, when GitHub returns it. */
    readonly by: Option.Option<string>;
  }>;
  readonly settingsUrl: string;
  /**
   * The repositories the installation covers. None when they weren't read because the
   * installation is suspended or isn't the only one; the classifier then treats it as covering
   * none.
   */
  readonly repositories: Option.Option<ReadonlyArray<RepositoryName>>;
}

/** A pending request from a member of `account` to install the App. */
export interface InstallationRequestFacts {
  readonly account: GitHubAccount;
  /** The login of the member who requested the installation. */
  readonly requester: string;
  readonly requestedAt: DateTime.Utc;
}

/** What `GET /repos/{owner}/{repo}` returned with the installation's token, after redirects. */
export type RepositoryProbe =
  | { readonly _tag: "Visible"; readonly name: RepositoryName }
  | { readonly _tag: "Invisible" };

/** What GitHub returned about the App, its installations, and the registry. */
export interface AccessFacts {
  readonly app: AppIdentity;
  /** The repository permissions that the App settings request, by name. */
  readonly appPermissions: Readonly<Record<string, string>>;
  readonly installations: ReadonlyArray<InstallationFacts>;
  readonly requests: ReadonlyArray<InstallationRequestFacts>;
  /** Every registry owner, with its type. */
  readonly owners: ReadonlyArray<GitHubAccount>;
  /** Keyed by canonical registry name; only for registry repositories that no installation lists. */
  readonly probes: ReadonlyMap<string, RepositoryProbe>;
}

const sameLogin = (left: string, right: string): boolean =>
  left.toLowerCase() === right.toLowerCase();

const ownerLogin = (repository: RepositoryName): string => splitRepositoryName(repository).owner;

/**
 * Returns the access problems of `registry` and the repositories that the only installation
 * covers. Compares logins and repository names without case. Lists problems that affect every
 * repository first, then the problems of each account, then those of each repository, in
 * registry order.
 */
export const classifyAccess = (
  registry: ReadonlyArray<RepositoryName>,
  facts: AccessFacts,
): Pick<AccessReport, "problems" | "covered"> => {
  const { app } = facts;
  const [installation, ...others] = facts.installations;

  if (installation !== undefined && others.length > 0) {
    const installations = facts.installations.map(({ account, settingsUrl }) =>
      InstallationSummary.make({
        account,
        settingsUrl,
        repositories: registry.filter((repository) =>
          sameLogin(ownerLogin(repository), account.login),
        ),
      }),
    );
    return { problems: [AppInstalledMoreThanOnce.make({ app, installations })], covered: [] };
  }

  if (installation !== undefined && Option.isSome(installation.suspended)) {
    const { at, by } = installation.suspended.value;
    const suspended = AppInstallationSuspended.make({
      app,
      account: installation.account,
      settingsUrl: installation.settingsUrl,
      suspendedBy: by,
      suspendedAt: at,
    });
    return { problems: [suspended], covered: [] };
  }

  const instanceWide: Array<AccessProblem> = [];
  const fromApp = missingPermissions(facts.appPermissions);
  if (Arr.isReadonlyArrayNonEmpty(fromApp)) {
    instanceWide.push(AppPermissionsMissing.make({ app, missing: fromApp }));
  }
  if (installation !== undefined) {
    const notAccepted = missingPermissions(installation.permissions).filter(
      (permission) => !fromApp.includes(permission),
    );
    if (Arr.isReadonlyArrayNonEmpty(notAccepted)) {
      instanceWide.push(
        AppPermissionsNotAccepted.make({
          app,
          account: installation.account,
          settingsUrl: installation.settingsUrl,
          missing: notAccepted,
        }),
      );
    }
  }

  // GitHub installs a private App only on its owner's account, so an installation elsewhere
  // means the App is public; `GET /app` doesn't return the visibility.
  const appPublic =
    installation !== undefined && !sameLogin(installation.account.login, app.owner.login);
  const listed = new Set(
    Option.getOrElse(
      Option.flatMap(Option.fromNullishOr(installation), (found) => found.repositories),
      () => [],
    ).map(canonicalRepositoryName),
  );
  const owners = new Map(facts.owners.map((account) => [account.login.toLowerCase(), account]));
  const covered: Array<RepositoryName> = [];
  const perRepository: Array<AccessProblem> = [];
  const uninstalled = new Map<
    string,
    { readonly account: GitHubAccount; readonly repositories: Arr.NonEmptyArray<RepositoryName> }
  >();

  for (const repository of registry) {
    const key = canonicalRepositoryName(repository);
    if (listed.has(key)) {
      covered.push(repository);
      continue;
    }
    const probe = facts.probes.get(key);
    if (probe?._tag === "Visible" && canonicalRepositoryName(probe.name) !== key) {
      perRepository.push(RepositoryRenamed.make({ repository, current: probe.name }));
      continue;
    }
    const login = ownerLogin(repository);
    const owner = owners.get(login.toLowerCase()) ?? GitHubAccount.make({ login, type: "Unknown" });
    if (owner.type === "Missing") {
      perRepository.push(RepositoryNotFound.make({ repository, ownerMissing: true }));
      continue;
    }
    if (installation !== undefined && sameLogin(installation.account.login, owner.login)) {
      perRepository.push(
        installation.selection === "selected"
          ? AppRepositoryNotSelected.make({
              app,
              repository,
              account: installation.account,
              settingsUrl: installation.settingsUrl,
            })
          : RepositoryNotFound.make({ repository, ownerMissing: false }),
      );
      continue;
    }
    const group = uninstalled.get(owner.login.toLowerCase());
    if (group === undefined) {
      uninstalled.set(owner.login.toLowerCase(), { account: owner, repositories: [repository] });
    } else {
      group.repositories.push(repository);
    }
  }

  const perAccount: Array<AccessProblem> = [...uninstalled.values()].map(
    ({ account, repositories }) => {
      const request = facts.requests.find((pending) =>
        sameLogin(pending.account.login, account.login),
      );
      if (request !== undefined) {
        return AppInstallationRequested.make({
          app,
          account,
          requester: request.requester,
          requestedAt: request.requestedAt,
          repositories,
        });
      }
      return sameLogin(account.login, app.owner.login) || appPublic
        ? AppNotInstalled.make({ app, account, repositories })
        : AppOwnedByOtherAccount.make({ app, account, repositories });
    },
  );
  if (installation === undefined && registry.length === 0) {
    perAccount.push(AppNotInstalled.make({ app, account: app.owner, repositories: [] }));
  }

  return { problems: [...instanceWide, ...perAccount, ...perRepository], covered };
};
