import type { GitHubIdentityKind } from "@usine/core/github-identity";
import type { LoopPermissions } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { WriterAccount } from "@usine/core/worker";
import { type Brand, Context, Effect, type Redacted, Schema } from "effect";
import { type GitHubError, TokenSource } from "../error.ts";
import { AppSlug, RepositoryId } from "../installation.ts";

const ACTOR_FIELDS = /\b(?:labelEvents|actor|author)\b/u;

/**
 * Returns whether the CEL expression `source` reads who made a change: a label event's actor, or
 * the author of an item, comment, review, or review thread comment. With a personal identity, usine
 * makes its changes as the operator, so these fields can't tell the operator's changes from usine's
 * or an agent's. Matches the field names anywhere in `source`, so a string literal with one of them
 * also counts.
 */
export const readsActors = (source: string): boolean => ACTOR_FIELDS.test(source);

/** A bearer token for GitHub requests. `InstallationToken` is one. */
export interface GitHubToken {
  /** Absent on a personal token, whose access GitHub checks on the request. */
  readonly actionsWrite?: boolean;
  readonly value: Redacted.Redacted<string>;
}

/** A token that opens one Attempt's repository, to renew before `expiresAt`. */
export class RepositoryToken extends Schema.Class<
  RepositoryToken,
  Brand.Brand<"@usine/github/identity/RepositoryToken">
>("@usine/github/RepositoryToken")({
  /** The bearer token, redacted in diagnostics and excluded from JSON encoding. */
  value: Schema.Redacted(Schema.NonEmptyString, { disallowJsonEncode: true }),
  expiresAt: Schema.DateTimeUtc,
  /** The git HTTPS user name: `x-access-token` for an App token, the operator's login otherwise. */
  username: Schema.NonEmptyString,
}) {}

/** The App's bot account, which usine's writes and Attempt commits appear under. */
export class AppWriter extends Schema.TaggedClass<
  AppWriter,
  Brand.Brand<"@usine/github/identity/AppWriter">
>("@usine/github/GitHubWriter/AppWriter")("AppWriter", {
  slug: AppSlug,
  account: WriterAccount,
}) {}

/**
 * Whether a token can push changes to files in `.github/workflows`: `withheld` when its scopes lack
 * `workflow`, and `unknown` when GitHub didn't list its scopes.
 */
export const WorkflowAccess = Schema.Literals(["granted", "withheld", "unknown"]);
export type WorkflowAccess = typeof WorkflowAccess.Type;

/**
 * The operator's account, which usine's writes and Attempt commits appear under with a personal
 * identity.
 */
export class PersonalWriter extends Schema.TaggedClass<
  PersonalWriter,
  Brand.Brand<"@usine/github/identity/PersonalWriter">
>("@usine/github/GitHubWriter/PersonalWriter")("PersonalWriter", {
  account: WriterAccount,
  /** Where usine reads the operator's token: gh, or `USINE_GITHUB_TOKEN`. */
  source: TokenSource,
  /** Whether the token, as read when the identity was built, can push workflow changes. */
  workflows: WorkflowAccess.pipe(Schema.withConstructorDefault(Effect.succeed("unknown" as const))),
}) {}

/** The account that usine's writes and Attempt commits appear under. */
export const GitHubWriter = Schema.Union([AppWriter, PersonalWriter]);
export type GitHubWriter = typeof GitHubWriter.Type;

/** Whether usine can post check runs, and the Apps whose check runs are usine's own. */
export class CheckRunAccess extends Schema.Class<
  CheckRunAccess,
  Brand.Brand<"@usine/github/identity/CheckRunAccess">
>("@usine/github/CheckRunAccess")({
  /**
   * `granted` when the App installation grants `checks: write`, `withheld` when it doesn't, and
   * `unavailable` for a personal identity, since GitHub lets only Apps create check runs.
   */
  post: Schema.Literals(["granted", "withheld", "unavailable"]),
  /** CI states leave out the check runs that these Apps posted. */
  ownApps: Schema.Array(AppSlug),
}) {
  /** Returns whether the App `slug`, the poster of a check run, is one of usine's own. */
  owns(slug: string | undefined): boolean {
    return this.ownApps.some((own) => own === slug);
  }
}

/** A registry repository that the identity can read and push to. */
export class ReachableRepository extends Schema.TaggedClass<
  ReachableRepository,
  Brand.Brand<"@usine/github/identity/ReachableRepository">
>("@usine/github/RepositoryAccess/ReachableRepository")("ReachableRepository", {
  /** The repository name as the registry spells it. */
  repository: RepositoryName,
  repositoryId: RepositoryId,
}) {}

/** Why the identity can't use a registry repository. */
export const UnreachableReason = Schema.Literals([
  "not-installed",
  "not-found",
  "read-only",
  "sso-required",
  "refused",
]);
export type UnreachableReason = typeof UnreachableReason.Type;

/**
 * The error for a registry repository that the identity can't use. Returned per repository, so the
 * other repositories still run.
 */
export class RepositoryUnreachableError extends Schema.TaggedError<
  RepositoryUnreachableError,
  Brand.Brand<"@usine/github/identity/RepositoryUnreachableError">
>("@usine/github/RepositoryUnreachableError")("RepositoryUnreachableError", {
  /** The repository name as the registry spells it. */
  repository: RepositoryName,
  reason: UnreachableReason,
  /** An operator-facing explanation of the access to grant. */
  message: Schema.NonEmptyString,
}) {}

/** The access of the identity to one registry repository. */
export type RepositoryAccess = ReachableRepository | RepositoryUnreachableError;

/**
 * The GitHub account that the instance acts as: its GitHub App, or a personal identity. It signs
 * every orchestrator request and gives each Attempt a token for its repository.
 */
export class GitHubIdentity extends Context.Service<
  GitHubIdentity,
  {
    /** Whether the instance acts on GitHub as its App or as a personal identity. */
    readonly kind: GitHubIdentityKind;
    /**
     * Returns the token for orchestrator requests: the App's installation-wide token, or the
     * operator's token.
     */
    readonly token: Effect.Effect<GitHubToken, GitHubError>;
    /** Returns the account that usine's writes and Attempt commits appear under. */
    readonly writer: Effect.Effect<GitHubWriter, GitHubError>;
    /** Lists the repositories that the identity can push to, for the registry picker. */
    readonly repositories: Effect.Effect<ReadonlyArray<RepositoryName>, GitHubError>;
    /**
     * Checks each repository of `registry`. Returns one result per entry, in input order; a
     * repository that the identity can't use is a `RepositoryUnreachableError` value, not a failed
     * effect.
     */
    readonly repositoryAccess: (
      registry: ReadonlyArray<RepositoryName>,
    ) => Effect.Effect<ReadonlyArray<RepositoryAccess>, GitHubError>;
    /**
     * Returns a token for an Attempt in `repository`. The App mints a new token for that repository
     * alone at `permissions`; a personal identity returns its own token.
     */
    readonly repositoryToken: (
      repository: RepositoryName,
      permissions: LoopPermissions,
    ) => Effect.Effect<RepositoryToken, GitHubError | RepositoryUnreachableError>;
    /** Returns whether usine can post check runs, and which check runs are its own. */
    readonly checkRuns: Effect.Effect<CheckRunAccess, GitHubError>;
  }
>()("@usine/github/identity/identity/GitHubIdentity") {}

export {
  GitHubError,
  GitHubTokenUnavailableError,
  TokenSource,
  TokenUnavailableReason,
  isRefusal,
} from "../error.ts";
