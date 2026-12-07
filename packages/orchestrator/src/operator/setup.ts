import { RepositoryName } from "@usine/core/repository";
import { GitHubAccount } from "@usine/github/account";
import { type Brand, Schema } from "effect";

/** The registry before the App exists: its repositories, and the account that owns each. */
const RegistryOwners = {
  /** The distinct owners of `repositories`, in registry order. */
  owners: Schema.Array(GitHubAccount),
  repositories: Schema.Array(RepositoryName),
};

export const SetupState = Schema.Union([
  Schema.TaggedStruct("NoApp", RegistryOwners),
  Schema.TaggedStruct("MissingKey", { message: Schema.String, ...RegistryOwners }),
  Schema.TaggedStruct("NeedsInstallation", {
    url: Schema.String,
    message: Schema.String,
  }),
  Schema.TaggedStruct("Repositories", {
    signIn: Schema.Boolean,
    github: Schema.Boolean,
  }),
  Schema.TaggedStruct("Ready", {}),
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
