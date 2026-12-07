import { RepositoryName } from "@usine/core/repository";
import { GitHubAccount } from "@usine/github/account";
import { AccessProblem } from "@usine/github/diagnosis";
import { type Brand, Schema } from "effect";

/** The registry before the App exists: its repositories, and the account that owns each. */
const RegistryOwners = {
  /** The distinct owners of `repositories`, in registry order. */
  owners: Schema.Array(GitHubAccount),
  repositories: Schema.Array(RepositoryName),
};

/** The access problems of registry repositories that don't stop setup. */
const Warnings = { problems: Schema.Array(AccessProblem) };

export const SetupState = Schema.Union([
  Schema.TaggedStruct("NoApp", RegistryOwners),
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

/** A refused operation that needs a service the server doesn't have, such as the GitHub App. */
export class BackendUnavailableError extends Schema.TaggedError<
  BackendUnavailableError,
  Brand.Brand<"@usine/orchestrator/operator/setup/BackendUnavailableError">
>("@usine/orchestrator/BackendUnavailableError")("BackendUnavailableError", {
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}
