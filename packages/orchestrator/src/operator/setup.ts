import { type Brand, Schema } from "effect";

/** A refused operation that needs a service the server doesn't have, such as the GitHub App. */
export class BackendUnavailableError extends Schema.TaggedError<
  BackendUnavailableError,
  Brand.Brand<"@usine/orchestrator/operator/setup/BackendUnavailableError">
>("@usine/orchestrator/BackendUnavailableError")("BackendUnavailableError", {
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}
