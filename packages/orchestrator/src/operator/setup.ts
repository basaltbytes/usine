import { type Brand, Effect, Schema } from "effect";

/** A refused operation that needs a service the server doesn't have, such as the GitHub App. */
export class BackendUnavailableError extends Schema.TaggedError<
  BackendUnavailableError,
  Brand.Brand<"@usine/orchestrator/operator/setup/BackendUnavailableError">
>("@usine/orchestrator/BackendUnavailableError")("BackendUnavailableError", {
  /**
   * What is unavailable: `operator_actions` while GitHub isn't connected, `github_access_check`
   * when usine acts on GitHub without an App, or `plugins` before the runtime starts them.
   */
  feature: Schema.Literals(["operator_actions", "github_access_check", "plugins"]).pipe(
    Schema.withConstructorDefault(Effect.succeed("operator_actions" as const)),
  ),
  /** The diagnostic text, for logs. */
  message: Schema.String,
}) {}
