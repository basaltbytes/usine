import { Schema } from "effect";

/**
 * The text of a CEL expression, such as a Loop's `if:` condition or a `{{ }}` interpolation.
 * Decoding rejects blank text; the expression engine checks syntax and types.
 */
export const Source = Schema.String.check(
  Schema.isPattern(/\S/u, { message: "Expected a non-blank CEL expression" }),
).pipe(Schema.brand("ExpressionSource"));
export type Source = typeof Source.Type;
