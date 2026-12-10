import { ConfigFileError, FileStage, InstancePath } from "@usine/core/configuration";
import { type Brand, Schema } from "effect";

export { ConfigFileError, ConfigProblem, FileStage, InstancePath } from "@usine/core/configuration";

/** An error loading the registry or settings, which fails the whole instance load. */
export class FactoryConfigError extends Schema.TaggedError<
  FactoryConfigError,
  Brand.Brand<"@usine/config/file/FactoryConfigError">
>("@usine/config/FactoryConfigError")("FactoryConfigError", {
  /** The relative file path or entity key associated with the failure. */
  file: InstancePath,
  /** The loading or validation stage that failed. */
  stage: FileStage,
  /** The diagnostic text describing the failure. */
  message: Schema.NonEmptyString,
}) {}

/** A file validation failure or an instance-wide loading failure. */
export const ConfigError = Schema.Union([ConfigFileError, FactoryConfigError]);

export type ConfigError = typeof ConfigError.Type;
