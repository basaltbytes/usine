import { type Brand, Schema } from "effect";
import { Can } from "./can.ts";
import { MessageCode } from "./message.ts";
import { OperationName } from "./plugin.ts";
import { RepositoryName } from "./repository.ts";

/** A button that opens an address outside the client. */
export class OpenAction extends Schema.TaggedClass<
  OpenAction,
  Brand.Brand<"@usine/core/display/OpenAction">
>("Action/Open")("Open", {
  /** The button's text, such as `Open the token page in Sentry`. */
  label: Schema.NonEmptyString,
  url: Schema.URLFromString,
}) {}

/**
 * A button that runs a declared operation in the server. A client calls the operation with
 * `operation`, `parameters`, and `repository` exactly as the block gives them.
 */
export class OperationAction extends Schema.TaggedClass<
  OperationAction,
  Brand.Brand<"@usine/core/display/OperationAction">
>("Action/Operation")("Operation", {
  /** The button's text, such as `Check again now`, from the catalog entry of the operation's label. */
  label: Schema.NonEmptyString,
  operation: OperationName,
  /** The operation's parameters, fixed when the server builds the block. */
  parameters: Schema.JsonObject,
  /** The repository that the call names, for an operation whose scope is a repository. */
  repository: Schema.OptionFromNullOr(RepositoryName),
  /** Whether a client asks the person to confirm before it calls. */
  confirm: Schema.Boolean,
  /** Whether the member who read the block may call the operation now, and why not. */
  can: Can,
}) {}

/** A button of a block: one that opens an address, or one that runs an operation. */
export const Action = Schema.Union([OpenAction, OperationAction]);
export type Action = typeof Action.Type;

/**
 * How much a notice means for work: `error` when something failed and stays failed until a person
 * acts, `warning` when work continues but is slowed, partial, or at risk, and `information` when
 * usine waits for a decision that the configuration asks for.
 */
export const NoticeSeverity = Schema.Literals(["information", "warning", "error"]);
export type NoticeSeverity = typeof NoticeSeverity.Type;

/** Something to tell a person: a need, a failure, a finding. */
export class Notice extends Schema.Class<Notice, Brand.Brand<"@usine/core/display/Notice">>(
  "@usine/core/Notice",
)({
  code: MessageCode,
  /** The values that the title and the sentence are built from. */
  data: Schema.JsonObject,
  severity: NoticeSeverity,
  /** The heading, as plain text. */
  title: Schema.NonEmptyString,
  /** The sentence, as Markdown. */
  message: Schema.String,
  actions: Schema.Array(Action),
}) {}

/** One value of a `Choice` input. */
export const FieldOption = Schema.Struct({
  value: Schema.String,
  label: Schema.NonEmptyString,
});
export type FieldOption = typeof FieldOption.Type;

/**
 * The control of a field: free text, a secret, a number, a toggle, one of `options`, a list of
 * strings, or a CEL expression, which the environment of the stream that the form names
 * completes. The set is closed within a major version.
 */
export const FieldInput = Schema.Union([
  Schema.TaggedStruct("Text", {}),
  /** A secret's value never travels; `set` says whether the settings hold one. */
  Schema.TaggedStruct("Secret", { set: Schema.Boolean }),
  Schema.TaggedStruct("Number", {}),
  Schema.TaggedStruct("Toggle", {}),
  Schema.TaggedStruct("Choice", { options: Schema.Array(FieldOption) }),
  Schema.TaggedStruct("List", {}),
  Schema.TaggedStruct("Expression", {}),
]);
export type FieldInput = typeof FieldInput.Type;

/** One input of a form: plugin settings, a stream's settings, an effect's or a tool's arguments. */
export class Field extends Schema.Class<Field, Brand.Brand<"@usine/core/display/Field">>(
  "@usine/core/Field",
)({
  /** The key of the value in the settings object. */
  key: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  help: Schema.OptionFromNullOr(Schema.String),
  input: FieldInput,
  required: Schema.Boolean,
  default: Schema.NullOr(Schema.Json),
}) {}

/** One line of what happened: an effect applied, a tool's action, a fact recorded. */
export class Entry extends Schema.Class<Entry, Brand.Brand<"@usine/core/display/Entry">>(
  "@usine/core/Entry",
)({
  /** What happened, as plain text, such as `Archived in Sentry`. */
  label: Schema.NonEmptyString,
  /** More about it, as plain text. */
  summary: Schema.OptionFromNullOr(Schema.String),
  /** The address that shows the result, such as the archived issue. */
  link: Schema.OptionFromNullOr(OpenAction),
  state: Schema.Literals(["done", "failed"]),
}) {}
