import { RepositoryName } from "@usine/core/repository";
import { type Brand, Match, Schema } from "effect";
import { GitHubAccount } from "../account.ts";
import { AppId } from "../credentials.ts";
import { AppSlug } from "../installation.ts";

/** Repository permissions as `name:level`, such as `contents:write`. */
const Missing = Schema.NonEmptyArray(Schema.NonEmptyString);

/** The instance's GitHub App, with the GitHub pages that change it. */
export class AppIdentity extends Schema.Class<
  AppIdentity,
  Brand.Brand<"@usine/github/diagnosis/problem/AppIdentity">
>("@usine/github/AppIdentity")({
  slug: AppSlug,
  /** The account that owns the App. GitHub installs a private App only on this account. */
  owner: GitHubAccount,
  /** The App settings page: under the owner's settings, or the organization's. */
  settingsUrl: Schema.NonEmptyString,
  /** The page where an account installs the App. */
  installUrl: Schema.NonEmptyString,
}) {}

/** One installation of the App, for `AppInstalledMoreThanOnce`. */
export class InstallationSummary extends Schema.Class<
  InstallationSummary,
  Brand.Brand<"@usine/github/diagnosis/problem/InstallationSummary">
>("@usine/github/InstallationSummary")({
  /** The account the App is installed on. */
  account: GitHubAccount,
  /** The installation settings page on GitHub. */
  settingsUrl: Schema.NonEmptyString,
  /** The registry repositories that belong to `account`. */
  repositories: Schema.Array(RepositoryName),
}) {}

/** GitHub refused the App's signed JWT. Affects every repository. */
export class AppCredentialsRejected extends Schema.TaggedClass<
  AppCredentialsRejected,
  Brand.Brand<"@usine/github/diagnosis/problem/AppCredentialsRejected">
>("@usine/github/AppCredentialsRejected")("AppCredentialsRejected", {
  appId: AppId,
  /** The HTTP status of GitHub's refusal, 401 or 404. */
  status: Schema.Int,
  /** GitHub's `message`, or empty when the response had none. */
  reason: Schema.String,
}) {}

/** The App isn't installed on the account that owns `repositories`, and that account can install it. */
export class AppNotInstalled extends Schema.TaggedClass<
  AppNotInstalled,
  Brand.Brand<"@usine/github/diagnosis/problem/AppNotInstalled">
>("@usine/github/AppNotInstalled")("AppNotInstalled", {
  app: AppIdentity,
  account: GitHubAccount,
  /** Empty when the registry is empty and the App has no installation. */
  repositories: Schema.Array(RepositoryName),
}) {}

/** `account` owns `repositories`, but another account owns the App, so `account` can't install it. */
export class AppOwnedByOtherAccount extends Schema.TaggedClass<
  AppOwnedByOtherAccount,
  Brand.Brand<"@usine/github/diagnosis/problem/AppOwnedByOtherAccount">
>("@usine/github/AppOwnedByOtherAccount")("AppOwnedByOtherAccount", {
  app: AppIdentity,
  account: GitHubAccount,
  repositories: Schema.NonEmptyArray(RepositoryName),
}) {}

/** A member of `account` requested the installation, and an owner of `account` hasn't approved it. */
export class AppInstallationRequested extends Schema.TaggedClass<
  AppInstallationRequested,
  Brand.Brand<"@usine/github/diagnosis/problem/AppInstallationRequested">
>("@usine/github/AppInstallationRequested")("AppInstallationRequested", {
  app: AppIdentity,
  account: GitHubAccount,
  /** The login of the member who requested the installation. */
  requester: Schema.NonEmptyString,
  requestedAt: Schema.DateTimeUtcFromString,
  repositories: Schema.Array(RepositoryName),
}) {}

/** The App has two or more installations; usine uses one. Affects every repository. */
export class AppInstalledMoreThanOnce extends Schema.TaggedClass<
  AppInstalledMoreThanOnce,
  Brand.Brand<"@usine/github/diagnosis/problem/AppInstalledMoreThanOnce">
>("@usine/github/AppInstalledMoreThanOnce")("AppInstalledMoreThanOnce", {
  app: AppIdentity,
  installations: Schema.Array(InstallationSummary).check(Schema.isMinLength(2)),
}) {}

/** The App's only installation is suspended. Affects every repository. */
export class AppInstallationSuspended extends Schema.TaggedClass<
  AppInstallationSuspended,
  Brand.Brand<"@usine/github/diagnosis/problem/AppInstallationSuspended">
>("@usine/github/AppInstallationSuspended")("AppInstallationSuspended", {
  app: AppIdentity,
  account: GitHubAccount,
  /** The installation settings page on GitHub. */
  settingsUrl: Schema.NonEmptyString,
  /** The login that suspended the installation, when GitHub returns it. */
  suspendedBy: Schema.OptionFromNullOr(Schema.NonEmptyString),
  suspendedAt: Schema.DateTimeUtcFromString,
}) {}

/** The App settings don't request required permissions. Affects every repository. */
export class AppPermissionsMissing extends Schema.TaggedClass<
  AppPermissionsMissing,
  Brand.Brand<"@usine/github/diagnosis/problem/AppPermissionsMissing">
>("@usine/github/AppPermissionsMissing")("AppPermissionsMissing", {
  app: AppIdentity,
  /** The permissions as `name:level`, such as `contents:write`. */
  missing: Missing,
}) {}

/**
 * The App settings request required permissions that the installation doesn't grant, because no
 * owner of the account accepted the change yet. Affects every repository.
 */
export class AppPermissionsNotAccepted extends Schema.TaggedClass<
  AppPermissionsNotAccepted,
  Brand.Brand<"@usine/github/diagnosis/problem/AppPermissionsNotAccepted">
>("@usine/github/AppPermissionsNotAccepted")("AppPermissionsNotAccepted", {
  app: AppIdentity,
  account: GitHubAccount,
  /** The installation settings page on GitHub. */
  settingsUrl: Schema.NonEmptyString,
  /** The permissions as `name:level`, such as `contents:write`. */
  missing: Missing,
}) {}

/** The installation on the repository's account has selected repositories, without `repository`. */
export class AppRepositoryNotSelected extends Schema.TaggedClass<
  AppRepositoryNotSelected,
  Brand.Brand<"@usine/github/diagnosis/problem/AppRepositoryNotSelected">
>("@usine/github/AppRepositoryNotSelected")("AppRepositoryNotSelected", {
  app: AppIdentity,
  repository: RepositoryName,
  account: GitHubAccount,
  /** The installation settings page on GitHub. */
  settingsUrl: Schema.NonEmptyString,
}) {}

/** GitHub redirects `repository` to `current`, its name after a rename or a transfer. */
export class RepositoryRenamed extends Schema.TaggedClass<
  RepositoryRenamed,
  Brand.Brand<"@usine/github/diagnosis/problem/RepositoryRenamed">
>("@usine/github/RepositoryRenamed")("RepositoryRenamed", {
  repository: RepositoryName,
  current: RepositoryName,
}) {}

/**
 * GitHub returns no repository named `repository`. `ownerMissing` is true when GitHub has no
 * account with the repository's owner login.
 */
export class RepositoryNotFound extends Schema.TaggedClass<
  RepositoryNotFound,
  Brand.Brand<"@usine/github/diagnosis/problem/RepositoryNotFound">
>("@usine/github/RepositoryNotFound")("RepositoryNotFound", {
  repository: RepositoryName,
  ownerMissing: Schema.Boolean,
}) {}

/** A reason that the GitHub App can't work, or can't reach a registry repository. */
export const AccessProblem = Schema.Union([
  AppCredentialsRejected,
  AppNotInstalled,
  AppOwnedByOtherAccount,
  AppInstallationRequested,
  AppInstalledMoreThanOnce,
  AppInstallationSuspended,
  AppPermissionsMissing,
  AppPermissionsNotAccepted,
  AppRepositoryNotSelected,
  RepositoryRenamed,
  RepositoryNotFound,
]);
export type AccessProblem = typeof AccessProblem.Type;

/** The result of one access check. */
export class AccessReport extends Schema.Class<
  AccessReport,
  Brand.Brand<"@usine/github/diagnosis/problem/AccessReport">
>("@usine/github/AccessReport")({
  checkedAt: Schema.DateTimeUtcFromString,
  /** Problems that affect every repository first, then per account, then per repository. */
  problems: Schema.Array(AccessProblem),
  /** Registry repositories that the one usable installation covers. */
  covered: Schema.Array(RepositoryName),
}) {}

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

/** A stable key per problem and subject, in lowercase, such as `app-owner:humans-connexion`. */
export const accessProblemKey = (problem: AccessProblem): string =>
  Match.valueTags(problem, {
    AppCredentialsRejected: () => "app-credentials",
    AppNotInstalled: ({ account }) => `app-not-installed:${account.login}`,
    AppOwnedByOtherAccount: ({ account }) => `app-owner:${account.login}`,
    AppInstallationRequested: ({ account }) => `installation-request:${account.login}`,
    AppInstalledMoreThanOnce: () => "installations",
    AppInstallationSuspended: ({ account }) => `suspended:${account.login}`,
    AppPermissionsMissing: () => "app-permissions",
    AppPermissionsNotAccepted: ({ account }) => `permissions-not-accepted:${account.login}`,
    AppRepositoryNotSelected: ({ repository }) => `not-selected:${repository}`,
    RepositoryRenamed: ({ repository }) => `renamed:${repository}`,
    RepositoryNotFound: ({ repository }) => `not-found:${repository}`,
  }).toLowerCase();
