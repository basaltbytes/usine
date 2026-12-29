import { Predicate, Redacted, Schema } from "effect";

/**
 * A `Redacted` string, kept as the instance it was given, so wiping it wipes the secret the
 * provider issued. `Schema.Redacted` stores a copy instead.
 */
export const RedactedString = Schema.declare(
  (input): input is Redacted.Redacted<string> =>
    Redacted.isRedacted(input) && input.pipe(Redacted.value, Predicate.isString),
  { expected: "Redacted<string>" },
);
