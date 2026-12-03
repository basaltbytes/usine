import { Schema } from "effect";

/** Returns `value` if it is a JSON object, and an empty object otherwise. */
export const objectValue = (value: Schema.Json | undefined): Schema.JsonObject =>
  Schema.is(Schema.JsonObject)(value) ? value : {};
