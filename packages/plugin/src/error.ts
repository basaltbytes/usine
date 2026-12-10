import { type Brand, Schema } from "effect";

/**
 * A failure of a plugin's code or of a call it made to the host, such as a layer that can't
 * build, a source that stopped, or a refused failure report.
 */
export class PluginError extends Schema.TaggedError<
  PluginError,
  Brand.Brand<"@usine/plugin/error/PluginError">
>()("PluginError", {
  message: Schema.String,
  /** The failure that caused it, kept for diagnostics. */
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
