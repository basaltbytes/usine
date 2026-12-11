import { MessageCode, type MessageEntry } from "@usine/core/message";
import { type Brand, Effect, Option, Schema } from "effect";

/** The locale of the English catalog: the server's sentences and `messages/en.json`. */
export const ENGLISH = "en";

/** One code of a catalog file, as JSON: its patterns and the JSON Schema of its data. */
export const MessageCatalogEntryJson = Schema.Struct({
  /** The sentence, an ICU MessageFormat pattern. */
  message: Schema.String,
  /** The heading of a notice that uses the code, an ICU MessageFormat pattern. */
  title: Schema.optionalKey(Schema.String),
  /** The JSON Schema (draft 2020-12) of the values that the patterns take, with its `$defs`. */
  data: Schema.JsonObject,
}).annotate({ title: "MessageCatalogEntry" });

export type MessageCatalogEntryJson = typeof MessageCatalogEntryJson.Type;

/**
 * A message catalog as JSON, the format of `messages/en.json` and of `GET /api/catalog/messages`:
 * each code with its patterns and the JSON Schema of its data. A translation has the same shape,
 * another `locale`, and no `data`.
 */
export const MessageCatalogJson = Schema.Struct({
  locale: Schema.String,
  messages: Schema.Record(MessageCode, MessageCatalogEntryJson),
}).annotate({ title: "MessageCatalog" });

export type MessageCatalogJson = typeof MessageCatalogJson.Type;

/** A catalog entry whose data schema has no JSON Schema, such as one that declares a class. */
export class MessageCatalogEncodingError extends Schema.TaggedError<
  MessageCatalogEncodingError,
  Brand.Brand<"@usine/api/catalog/MessageCatalogEncodingError">
>()("MessageCatalogEncodingError", {
  code: Schema.String,
  message: Schema.String,
}) {}

const decodeJsonObject = Schema.decodeUnknownEffect(Schema.JsonObject);

/** Returns the JSON Schema of `entry`'s data, with its definitions under `$defs`. */
const dataJsonSchema = Effect.fn("dataJsonSchema")(function* (entry: MessageEntry) {
  const document = yield* Effect.try({
    try: () => Schema.toJsonSchemaDocument(entry.data),
    catch: (cause) =>
      MessageCatalogEncodingError.make({
        code: entry.code,
        message: `The data of ${entry.code} has no JSON Schema: ${String(cause)}`,
      }),
  });
  return yield* decodeJsonObject(
    Object.keys(document.definitions).length === 0
      ? document.schema
      : { ...document.schema, $defs: document.definitions },
  ).pipe(
    Effect.mapError((issue) =>
      MessageCatalogEncodingError.make({
        code: entry.code,
        message: `The JSON Schema of the data of ${entry.code} isn't JSON: ${String(issue)}`,
      }),
    ),
  );
});

/**
 * Returns the English catalog of `entries` as JSON, with the codes in order. Fails with
 * `MessageCatalogEncodingError` when the data schema of an entry has no JSON Schema.
 */
export const messageCatalogJson = Effect.fn("messageCatalogJson")(function* (
  entries: ReadonlyArray<MessageEntry>,
) {
  const sorted = [...entries].sort((left, right) => (left.code < right.code ? -1 : 1));
  const messages: Record<MessageCode, MessageCatalogEntryJson> = {};
  for (const entry of sorted) {
    const data = yield* dataJsonSchema(entry);
    messages[entry.code] = Option.match(entry.title, {
      onNone: () => ({ message: entry.template, data }),
      onSome: (title) => ({ message: entry.template, title, data }),
    });
  }
  const catalog: MessageCatalogJson = { locale: ENGLISH, messages };
  return catalog;
});
