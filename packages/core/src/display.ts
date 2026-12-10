import { type Brand, Schema } from "effect";
import { MessageCode } from "./message.ts";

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
 * A button of a notice. #1633 adds the button that runs a declared operation in the server;
 * until then a notice's buttons open addresses.
 */
export const Action = Schema.Union([OpenAction]);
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
 * The control of a field: free text, a secret (whose value never travels; a form shows whether
 * one is set), a number, a toggle, one of `options`, a list of strings, or a CEL expression.
 */
export const FieldInput = Schema.Union([
  Schema.TaggedStruct("Text", {}),
  Schema.TaggedStruct("Secret", {}),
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
