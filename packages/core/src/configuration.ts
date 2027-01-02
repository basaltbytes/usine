import { type Brand, Match, Option, Schema, SchemaIssue } from "effect";
import { Source } from "./expression.ts";
import { MessageCode } from "./message.ts";

/** The configuration entity categories that can change in a revision. */
export const ConfigurationEntityKind = Schema.Literals([
  "settings",
  "worker",
  "repository",
  "project",
  "label",
  "loop",
  "agent",
  "binding",
  "rule",
  "plugin",
]);
export type ConfigurationEntityKind = typeof ConfigurationEntityKind.Type;

/**
 * An entity identifier within its kind; settings use `instance`, version 2 loops use
 * `project/loop`, and labels use `project/label`.
 */
export const ConfigurationEntityId = Schema.NonEmptyString.pipe(
  Schema.brand("ConfigurationEntityId"),
);
export type ConfigurationEntityId = typeof ConfigurationEntityId.Type;

/** The kind and identifier that uniquely identify one configuration entity. */
export class ConfigurationEntityKey extends Schema.Class<
  ConfigurationEntityKey,
  Brand.Brand<"@usine/core/configuration/ConfigurationEntityKey">
>("@usine/config/ConfigurationEntityKey")({
  /** The entity category used to interpret its value. */
  kind: ConfigurationEntityKind,
  /** The identifier within the category; settings use `instance`. */
  identifier: ConfigurationEntityId,
}) {
  /** Returns `kind:identifier` for entity lookup and comparison. */
  get key(): string {
    return `${this.kind}:${this.identifier}`;
  }
}

/** A nonnegative revision number; zero identifies an uninitialized configuration. */
export const ConfigurationRevisionNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.brand("ConfigurationRevisionNumber"),
);
export type ConfigurationRevisionNumber = typeof ConfigurationRevisionNumber.Type;

/** A file path relative to the instance folder. */
export const InstancePath = Schema.NonEmptyString.pipe(Schema.brand("InstancePath"));

export type InstancePath = typeof InstancePath.Type;

/**
 * The loading or validation stage that produced a configuration diagnostic. `plugin` is the
 * diagnostic of a stored loop or supervisor rule whose plugin isn't loaded.
 */
export const FileStage = Schema.Literals([
  "expression",
  "frontmatter",
  "plugin",
  "read",
  "reference",
  "schema",
  "yaml",
]);

export type FileStage = typeof FileStage.Type;

/** A field-level diagnostic with an optional CEL expression and character offset. */
export const ConfigProblem = Schema.Struct({
  /** The field path, using property names and zero-based array indexes. */
  path: Schema.Array(Schema.Union([Schema.String, Schema.Finite])),
  /** The validation message for this field. */
  message: Schema.String,
  /** The CEL source associated with the problem, when available. */
  expression: Schema.optionalKey(Source),
  /** Zero-based offset in the expression. */
  position: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /**
   * The catalog code of a problem that a plugin's settings check found, such as
   * `github.webhooks_need_app`, or of one that the core raised about a check, when available.
   */
  code: Schema.optionalKey(MessageCode),
  /** The data of `code`'s entry, from which `message` was built. */
  data: Schema.optionalKey(Schema.JsonObject),
});

/**
 * A failure associated with one file or entity at a validation stage. Permissive folder loading
 * quarantines the affected agent or loop.
 */
export class ConfigFileError extends Schema.TaggedError<
  ConfigFileError,
  Brand.Brand<"@usine/core/configuration/ConfigFileError">
>("@usine/config/ConfigFileError")("ConfigFileError", {
  /** The relative file path or entity key associated with the failure. */
  file: InstancePath,
  /** The loading or validation stage that failed. */
  stage: FileStage,
  /** The CEL source that failed, or `None` for failures unrelated to an expression. */
  expression: Schema.OptionFromOptionalKey(Source),
  /** The diagnostic text describing the failure. */
  message: Schema.NonEmptyString,
  /** Field-level diagnostics when available, including paths and optional expression offsets. */
  details: ConfigProblem.pipe(Schema.Array, Schema.optionalKey),
}) {
  /**
   * Converts `error` into a schema-stage diagnostic for `file`, preserving field paths and
   * validation messages.
   */
  static fromSchema(file: InstancePath, error: Schema.SchemaError): ConfigFileError {
    const details = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues.map(
      ({ path, message }) => ({
        path: (path ?? []).map((segment) =>
          Match.value(segment).pipe(
            Match.when(Match.string, (key) => key),
            Match.when(Match.number, (key) => key),
            Match.when(Match.symbol, String),
            Match.orElse(({ key }) => String(key)),
          ),
        ),
        message,
      }),
    );
    return ConfigFileError.make({
      file,
      stage: "schema",
      expression: Option.none(),
      message: SchemaIssue.makeFormatterDefault()(error.issue),
      details,
    });
  }
}

/**
 * The pages the web UI shows: `all`, or `essential` for Overview without statistics, each
 * project's board, Tasks list, and Loops pages, task pages, and run pages. The operator API is
 * the same for both.
 */
export const WebPages = Schema.Literals(["all", "essential"]);
export type WebPages = typeof WebPages.Type;
