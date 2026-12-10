import { Schema } from "effect";

/** The key of a cursor; losing a cursor only repeats work. */
export const CursorKey = Schema.NonEmptyString.pipe(Schema.brand("CursorKey"));

export type CursorKey = typeof CursorKey.Type;
