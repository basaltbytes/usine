import type { LoopPermissions } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, Effect, Schema } from "effect";
import {
  InstallationId,
  RepositoryId,
  Installation,
  type InstallationGrants,
  type TokenScope,
} from "./installation.ts";

/** The repository permissions required for polling, label updates, and agent-authored changes. */
export const REQUIRED_REPOSITORY_PERMISSIONS = {
  /** Reads check runs for pull request selection. */
  checks: "read",
  /** Allows repository reads and agent-authored commits. */
  contents: "write",
  /** Allows issue comments and label updates. */
  issues: "write",
  /** Reads repository metadata; GitHub grants this permission automatically. */
  metadata: "read",
  /** Allows pull request creation, reviews, and updates. */
  pull_requests: "write",
} as const;

/** A repository permission that the App installation must grant at the required level. */
export type RequiredRepositoryPermission = keyof typeof REQUIRED_REPOSITORY_PERMISSIONS;

/**
 * The repository permissions that the App requests: the required ones, `actions: write`, `checks: write`, and
 * `workflows`, which an installation may withhold. Without `checks: write`, the shared token reads
 * check runs only, and usine posts no check run. Without `workflows`, tokens omit it, so GitHub
 * refuses agent pushes that add, change, or delete GitHub workflow files.
 */
export const APP_REPOSITORY_PERMISSIONS = {
  ...REQUIRED_REPOSITORY_PERMISSIONS,
  /** Only the orchestrator can rerun workflows. */
  actions: "write",
  /** Allows the orchestrator to post the check runs of Loops that name one. */
  checks: "write",
  /** Allows agent-authored changes to GitHub workflow files. */
  workflows: "write",
} as const;

/** The repository permissions that one installation token requests. */
export type TokenPermissions = Readonly<
  Partial<Record<keyof typeof APP_REPOSITORY_PERMISSIONS, "read" | "write">>
>;

/**
 * The repository permissions of an attempt's token for each loop permission level.
 * A `read` token can read code and post reviews and comments (`pull_requests` and `issues` are
 * `write`), but can't push, merge, or update a branch, which need `contents: write`. Names and
 * levels follow the installation token API:
 * https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps
 */
export const WORKER_TOKEN_PERMISSIONS = {
  /** Allows code changes and item writes for an attempt. */
  write: {
    /** Reads check runs for the attempt. */
    checks: "read",
    /** Allows code reads and pushes. */
    contents: "write",
    /** Allows issue comments and label updates. */
    issues: "write",
    /** Reads repository metadata. */
    metadata: "read",
    /** Allows pull request comments, reviews, and updates. */
    pull_requests: "write",
    /** Allows pushes that create or update GitHub workflow files, if the installation grants it. */
    workflows: "write",
  },
  /** Allows code reads and item writes, including reviews and comments; code pushes require write access. */
  read: {
    /** Reads check runs for the attempt. */
    checks: "read",
    /** Allows code reads; GitHub refuses pushes and branch updates. */
    contents: "read",
    /** Allows issue comments and label updates. */
    issues: "write",
    /** Reads repository metadata. */
    metadata: "read",
    /** Allows pull request comments, reviews, and updates. */
    pull_requests: "write",
  },
} as const satisfies Record<LoopPermissions, TokenPermissions>;

/**
 * Returns the repository permissions to request for a token of `scope`: the shared token gets
 * `APP_REPOSITORY_PERMISSIONS`, and an attempt token gets its level's `WORKER_TOKEN_PERMISSIONS`.
 * Runs `grants` for the installation's optional grants only when that set includes `workflows`, `actions`, or
 * `checks: write`, so a `read` token never runs it. Omits `actions` and `workflows`, and lowers `checks` to
 * `read`, when the installation withholds them, because GitHub refuses a token request for a
 * permission that the installation doesn't grant.
 */
export const tokenPermissions = <E>(
  scope: TokenScope,
  grants: Effect.Effect<InstallationGrants, E>,
): Effect.Effect<TokenPermissions, E> => {
  const requested: TokenPermissions =
    scope._tag === "InstallationWide"
      ? APP_REPOSITORY_PERMISSIONS
      : WORKER_TOKEN_PERMISSIONS[scope.permissions];
  const { workflows, checks, actions, ...others } = requested;
  if (actions === undefined && workflows === undefined && checks !== "write")
    return Effect.succeed(requested);
  return Effect.map(grants, (grant): TokenPermissions => {
    const level = checks === "write" && grant.checks === "withheld" ? "read" : checks;
    const withChecks: TokenPermissions =
      level === undefined ? others : { ...others, checks: level };
    const withActions =
      actions !== undefined && grant.actions === "granted"
        ? { ...withChecks, actions }
        : withChecks;
    return workflows !== undefined && grant.workflows === "granted"
      ? { ...withActions, workflows }
      : withActions;
  });
};

const grants = (actual: string | undefined, required: "read" | "write"): boolean =>
  actual === required || (required === "read" && actual === "write");

/** Returns the required repository permissions that `granted` doesn't satisfy, as `name:level` strings. */
export const missingPermissions = (
  granted: Readonly<Record<string, string>>,
): ReadonlyArray<string> =>
  Object.entries(REQUIRED_REPOSITORY_PERMISSIONS).flatMap(([permission, required]) =>
    grants(granted[permission], required) ? [] : [`${permission}:${required}`],
  );

/** A registered repository covered by the GitHub App installation. */
export class CoveredProject extends Schema.TaggedClass<
  CoveredProject,
  Brand.Brand<"@usine/github/access/CoveredProject">
>("@usine/github/ProjectAccess/CoveredProject")("CoveredProject", {
  /** The installation that can mint a token for this repository. */
  installationId: InstallationId,
  /** The managed repository name as supplied in the registry. */
  repository: RepositoryName,
  /** The GitHub repository ID used to restrict a worker token to this repository. */
  repositoryId: RepositoryId,
}) {}

/** The error for a registry repository the installation doesn't cover. Returned per repository, so covered repositories can still run. */
export class ProjectNotInstalledError extends Schema.TaggedError<
  ProjectNotInstalledError,
  Brand.Brand<"@usine/github/access/ProjectNotInstalledError">
>("@usine/github/ProjectNotInstalledError")("ProjectNotInstalledError", {
  /** The registry repository missing from the installation. */
  repository: RepositoryName,
  /** An operator-facing explanation of the missing repository access. */
  message: Schema.NonEmptyString,
}) {}

/** The installation coverage of one registered repository. */
export const ProjectAccess = Schema.Union([CoveredProject, ProjectNotInstalledError]);
export type ProjectAccess = typeof ProjectAccess.Type;

/** A repository accessible to the installation, identified by GitHub's numeric ID and owner/name. */
export interface InstalledRepository {
  /** The repository ID returned by the installation repositories API. */
  readonly id: RepositoryId;
  /** The owner/name returned by GitHub; coverage matching ignores case. */
  readonly name: RepositoryName;
}

/**
 * Returns one coverage result per entry in `registry`, preserving its order and spelling.
 * Matches names against `installed` without case sensitivity and uses `installation.id` for
 * covered repositories. Missing repositories produce individual `ProjectNotInstalledError`
 * values, so callers can continue with covered repositories.
 */
export const deriveProjectAccess = (
  installation: Installation,
  registry: ReadonlyArray<RepositoryName>,
  installed: ReadonlyArray<InstalledRepository>,
): ReadonlyArray<ProjectAccess> => {
  const byName = new Map(installed.map((repo) => [repo.name.toLowerCase(), repo]));
  return registry.map((repository) => {
    const match = byName.get(repository.toLowerCase());
    return match === undefined
      ? ProjectNotInstalledError.make({
          repository,
          message: `The GitHub App installation has no access to "${repository}"`,
        })
      : CoveredProject.make({
          installationId: installation.id,
          repository,
          repositoryId: match.id,
        });
  });
};

/** The error when the installation lacks required repository permissions; `missing` uses `name:level` form. */
export class AppPermissionError extends Schema.TaggedError<
  AppPermissionError,
  Brand.Brand<"@usine/github/access/AppPermissionError">
>("@usine/github/AppPermissionError")("AppPermissionError", {
  /** Unsatisfied repository permissions as `name:level` strings; a write grant satisfies a read requirement. */
  missing: Schema.Array(Schema.NonEmptyString).check(Schema.isNonEmpty()),
  /** An operator-facing explanation of the grants needed on the App and installation. */
  message: Schema.NonEmptyString,
}) {}
