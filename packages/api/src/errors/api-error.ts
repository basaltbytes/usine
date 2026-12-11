import { type Cause, Schema } from "effect";

/** The wire fields of an API error whose code is `Code` and whose data has `Fields`. */
type ApiErrorStruct<Code extends string, Fields extends Schema.Struct.Fields> = Schema.Struct<{
  readonly code: Schema.Literal<Code>;
  readonly data: Schema.Struct<Fields>;
  readonly message: typeof Schema.String;
}>;

/** An API error class: one code, its HTTP status, and the schema of its data. */
export type ApiErrorClass<
  Self,
  Code extends string,
  Fields extends Schema.Struct.Fields,
> = Schema.Class<Self, ApiErrorStruct<Code, Fields>, Cause.YieldableError> & {
  readonly code: Code;
  readonly status: number;
  readonly data: Schema.Struct<Fields>;
};

/**
 * Returns the class of the API error `code`, answered with `status`, whose data has `fields`. The
 * wire shape is `{ code, data, message }`: `message` is the sentence that the catalog entry of
 * `code` builds from `data` (see `apiError` in `@usine/api/messages`), and `data` holds every value
 * that the sentence names.
 */
export const ApiError =
  <Self>() =>
  <const Code extends string, const Fields extends Schema.Struct.Fields>(
    code: Code,
    status: number,
    fields: Fields,
  ): ApiErrorClass<Self, Code, Fields> => {
    const data = Schema.Struct(fields);
    const base = Schema.Error<Self>(code)(
      {
        code: Schema.Literal(code),
        data,
        message: Schema.String.annotate({
          description:
            "The sentence, as Markdown, that the catalog entry of `code` builds from `data`.",
        }),
      },
      { httpApiStatus: status, title: code },
    );
    // SAFETY: `base` is the class of `Self` with these fields; `Self` is the subclass, so the
    // conditional type of `Schema.Error` can't resolve here.
    // oxlint-disable-next-line usine/no-chained-type-assertions -- the unresolved conditional type has no overlap to narrow through
    return Object.assign(base, { code, status, data }) as unknown as ApiErrorClass<
      Self,
      Code,
      Fields
    >;
  };
