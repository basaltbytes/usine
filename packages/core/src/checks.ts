import { Schema } from "effect";

/** Returns a string schema that rejects text without a non-whitespace character with `message`. */
export const nonBlankString = (message: string) =>
  Schema.String.check(Schema.isPattern(/\S/u, { message }));
