import { RepositoryName } from "@usine/core/repository";
import { WorkerKind, WorkerName, WriterLogin } from "@usine/core/worker";
import { GitHubAccount } from "@usine/github/account";
import { AccessProblem } from "@usine/github/diagnosis";
import { TokenSource, WorkflowAccess } from "@usine/github/identity";
import { type Brand, Schema } from "effect";

/** The registry before the App exists: its repositories, and the account that owns each. */
const RegistryOwners = {
  /** The distinct owners of `repositories`, in registry order. */
  owners: Schema.Array(GitHubAccount),
  repositories: Schema.Array(RepositoryName),
};

/** The access problems of registry repositories that don't stop setup. */
const Warnings = { problems: Schema.Array(AccessProblem) };

/** usine can act on GitHub as the account of the operator's token. */
const PersonalReady = Schema.TaggedStruct("PersonalReady", {
  /** The operator's GitHub login, which usine's writes would appear under. */
  login: WriterLogin,
  /** Where usine reads the operator's token: `gh`, or `environment` for `USINE_GITHUB_TOKEN`. */
  source: TokenSource,
  workflows: WorkflowAccess,
});

/** usine can't use the operator's token, for the reason that `message` gives. */
const PersonalUnavailable = Schema.TaggedStruct("PersonalUnavailable", {
  /** What to fix, such as signing in to gh. */
  message: Schema.String,
});

/** A worker isn't local, so its attempts can't get the operator's own token. */
const PersonalNotLocal = Schema.TaggedStruct("PersonalNotLocal", {
  /** The first worker in the configuration that isn't local. */
  worker: WorkerName,
  kind: WorkerKind,
});

/** Whether the instance could act on GitHub as the operator's own account. */
export const PersonalOption = Schema.Union([PersonalReady, PersonalUnavailable, PersonalNotLocal]);
export type PersonalOption = typeof PersonalOption.Type;

export const SetupState = Schema.Union([
  /**
   * The instance acts as its GitHub App and has no App credentials, so setup offers the choice
   * between a personal identity and a new App.
   */
  Schema.TaggedStruct("NoApp", {
    ...RegistryOwners,
    personal: PersonalOption,
    /** Whether `.usine` has the credentials of an App that was set aside to create another one. */
    replaced: Schema.Boolean,
  }),
  /**
   * The instance acts as a personal identity, and the account of the token isn't signed in yet.
   * Setup checks the access to the registry repositories before it signs the account in.
   */
  PersonalReady,
  /** The instance acts as a personal identity, and usine can't use the token. */
  PersonalUnavailable,
  Schema.TaggedStruct("MissingKey", { message: Schema.String, ...RegistryOwners }),
  /**
   * The App can't work on any registry repository: a problem affects every repository, or no
   * registry repository is covered.
   */
  Schema.TaggedStruct("NeedsInstallation", { problems: Schema.NonEmptyArray(AccessProblem) }),
  Schema.TaggedStruct("Repositories", {
    signIn: Schema.Boolean,
    github: Schema.Boolean,
    ...Warnings,
  }),
  Schema.TaggedStruct("Ready", Warnings),
]);
export type SetupState = typeof SetupState.Type;

/** A registry repository that the account of a personal identity can't use, and why. */
export const RefusedRepository = Schema.Struct({
  repository: RepositoryName,
  /** The access to grant, such as push access to the repository. */
  message: Schema.String,
});
export type RefusedRepository = typeof RefusedRepository.Type;

/** The result of choosing how the instance acts on GitHub during setup. */
export const SetupIdentityOutcome = Schema.Union([
  /** The choice is saved. With a personal identity, the browser is signed in as its account. */
  Schema.TaggedStruct("Saved", {}),
  /** The account of the personal identity can't use these registry repositories; nothing is saved. */
  Schema.TaggedStruct("AccessRefused", {
    repositories: Schema.NonEmptyArray(RefusedRepository),
  }),
]);
export type SetupIdentityOutcome = typeof SetupIdentityOutcome.Type;

/** A refused operation that needs a service the server doesn't have, such as the GitHub App. */
export class BackendUnavailableError extends Schema.TaggedError<
  BackendUnavailableError,
  Brand.Brand<"@usine/orchestrator/operator/setup/BackendUnavailableError">
>("@usine/orchestrator/BackendUnavailableError")("BackendUnavailableError", {
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}
